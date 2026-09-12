package services

import (
	"bytes"
	"crypto/sha256"
	"crypto/subtle"
	"encoding/binary"
	"encoding/hex"
	"encoding/json"
	"fmt"
	"math"
	"regexp"
	"strconv"
	"unicode/utf8"
)

const (
	relayProtocolVersion            = 2
	relayFileChunkKind              = 1
	relayMinFileChunkSize     int64 = 60 * 1024
	relayMaxFileChunkSize     int64 = 240 * 1024
	relayFileChunkGranularity int64 = 1024
	relayMaxHeaderBytes             = 8 * 1024
	relayFramePrefixBytes           = 10
	relayMaxSafeInteger       int64 = 1<<53 - 1
	relayInitialIntegrityHash       = "0000000000000000000000000000000000000000000000000000000000000000"
)

var (
	relayFileMagic      = [4]byte{'C', 'H', 'N', '2'}
	relayFileIDPattern  = regexp.MustCompile(`^[A-Za-z0-9_-]{1,128}$`)
	relaySHA256Pattern  = regexp.MustCompile(`^[a-f0-9]{64}$`)
	relayDecimalPattern = regexp.MustCompile(`^(0|[1-9][0-9]*)$`)
)

type relayFileChunkHeader struct {
	FileID      string
	ChunkIndex  int64
	TotalChunks int64
	ByteLength  int64
	ChunkHash   string
}

type relayFileChunkFrame struct {
	Header  relayFileChunkHeader
	Payload []byte
}

type relayFileDeclaration struct {
	fileID        string
	generation    string
	size          int64
	totalChunks   int64
	chunkSize     int64
	nextChunk     int64
	receivedBytes int64
}

type relayFilePolicy struct {
	maxFileBytes int64
	active       *relayFileDeclaration
}

type relayFileMetadataWire struct {
	ProtocolVersion    json.Number `json:"protocolVersion"`
	ID                 string      `json:"id"`
	Generation         string      `json:"generation"`
	Name               string      `json:"name"`
	Size               json.Number `json:"size"`
	Type               string      `json:"type"`
	ChunkSize          json.Number `json:"chunkSize"`
	TotalChunks        json.Number `json:"totalChunks"`
	Resume             *bool       `json:"resume"`
	StartChunk         json.Number `json:"startChunk"`
	StartBytes         json.Number `json:"startBytes"`
	StartIntegrityHash string      `json:"startIntegrityHash"`
	AwaitingCompletion *bool       `json:"awaitingCompletion"`
}

type relayFileAbortWire struct {
	FileID     string `json:"fileId"`
	Generation string `json:"generation"`
}

type relayFileChunkHeaderWire struct {
	FileID      string      `json:"fileId"`
	ChunkIndex  json.Number `json:"chunkIndex"`
	TotalChunks json.Number `json:"totalChunks"`
	ByteLength  json.Number `json:"byteLength"`
	ChunkHash   string      `json:"chunkHash"`
}

func parseRelayMaxFileBytes(value string) (int64, error) {
	if !relayDecimalPattern.MatchString(value) {
		return 0, fmt.Errorf("relay_max_file_size must be a non-negative integer number of MiB")
	}
	megabytes, err := strconv.ParseUint(value, 10, 64)
	if err != nil || megabytes > uint64(math.MaxInt64/(1024*1024)) {
		return 0, fmt.Errorf("relay_max_file_size is too large")
	}
	return int64(megabytes) * 1024 * 1024, nil
}

func parseRelayFileChunkFrame(data []byte) (relayFileChunkFrame, error) {
	if len(data) < relayFramePrefixBytes {
		return relayFileChunkFrame{}, fmt.Errorf("file frame is shorter than the protocol prefix")
	}
	if !bytes.Equal(data[:4], relayFileMagic[:]) {
		return relayFileChunkFrame{}, fmt.Errorf("file frame magic is invalid")
	}
	if data[4] != relayProtocolVersion {
		return relayFileChunkFrame{}, fmt.Errorf("file frame protocol version is invalid")
	}
	if data[5] != relayFileChunkKind {
		return relayFileChunkFrame{}, fmt.Errorf("file frame kind is invalid")
	}

	headerLength := uint64(binary.BigEndian.Uint32(data[6:10]))
	if headerLength == 0 || headerLength > relayMaxHeaderBytes {
		return relayFileChunkFrame{}, fmt.Errorf("file frame header length is invalid")
	}
	if headerLength > uint64(len(data)-relayFramePrefixBytes) {
		return relayFileChunkFrame{}, fmt.Errorf("file frame ends before its declared header")
	}
	headerEnd := relayFramePrefixBytes + int(headerLength)
	if !utf8.Valid(data[relayFramePrefixBytes:headerEnd]) {
		return relayFileChunkFrame{}, fmt.Errorf("file frame header is not valid UTF-8")
	}
	payload := data[headerEnd:]
	if len(payload) > int(relayMaxFileChunkSize) {
		return relayFileChunkFrame{}, fmt.Errorf("file frame payload exceeds the negotiated protocol limit")
	}

	var wire relayFileChunkHeaderWire
	if err := json.Unmarshal(data[relayFramePrefixBytes:headerEnd], &wire); err != nil {
		return relayFileChunkFrame{}, fmt.Errorf("file frame header is invalid JSON: %w", err)
	}
	if !relayFileIDPattern.MatchString(wire.FileID) {
		return relayFileChunkFrame{}, fmt.Errorf("file frame ID is invalid")
	}
	chunkIndex, err := parseRelaySafeInteger(wire.ChunkIndex, "chunk index")
	if err != nil {
		return relayFileChunkFrame{}, err
	}
	totalChunks, err := parseRelaySafeInteger(wire.TotalChunks, "total chunks")
	if err != nil || totalChunks == 0 {
		return relayFileChunkFrame{}, fmt.Errorf("file frame total chunks must be a positive safe integer")
	}
	if chunkIndex >= totalChunks {
		return relayFileChunkFrame{}, fmt.Errorf("file frame chunk index is outside the declared count")
	}
	byteLength, err := parseRelaySafeInteger(wire.ByteLength, "byte length")
	if err != nil || byteLength > relayMaxFileChunkSize {
		return relayFileChunkFrame{}, fmt.Errorf("file frame byte length is invalid")
	}
	if byteLength != int64(len(payload)) {
		return relayFileChunkFrame{}, fmt.Errorf("file frame byte length does not match its payload")
	}
	if !relaySHA256Pattern.MatchString(wire.ChunkHash) {
		return relayFileChunkFrame{}, fmt.Errorf("file frame chunk hash is invalid")
	}
	digest := sha256.Sum256(payload)
	expectedHash := hex.EncodeToString(digest[:])
	if subtle.ConstantTimeCompare([]byte(expectedHash), []byte(wire.ChunkHash)) != 1 {
		return relayFileChunkFrame{}, fmt.Errorf("file frame chunk hash does not match its payload")
	}

	return relayFileChunkFrame{
		Header: relayFileChunkHeader{
			FileID:      wire.FileID,
			ChunkIndex:  chunkIndex,
			TotalChunks: totalChunks,
			ByteLength:  byteLength,
			ChunkHash:   wire.ChunkHash,
		},
		Payload: payload,
	}, nil
}

func (policy *relayFilePolicy) acceptText(data []byte) error {
	if !utf8.Valid(data) {
		return fmt.Errorf("relay text message is not valid UTF-8")
	}
	var envelope struct {
		Type    string          `json:"type"`
		Payload json.RawMessage `json:"payload"`
	}
	if err := json.Unmarshal(data, &envelope); err != nil {
		return nil
	}
	switch envelope.Type {
	case "file-abort":
		return policy.acceptAbort(envelope.Payload)
	case "file-metadata":
		if policy.active != nil {
			return fmt.Errorf("another file declaration is still active")
		}

		declaration, err := parseRelayFileMetadata(envelope.Payload, policy.maxFileBytes)
		if err != nil {
			return err
		}
		if declaration.nextChunk < declaration.totalChunks {
			policy.active = declaration
		}
	}
	return nil
}

func (policy *relayFilePolicy) acceptAbort(data []byte) error {
	var wire relayFileAbortWire
	if err := json.Unmarshal(data, &wire); err != nil {
		return fmt.Errorf("file abort is invalid JSON: %w", err)
	}
	if !relayFileIDPattern.MatchString(wire.FileID) {
		return fmt.Errorf("file abort ID is invalid")
	}
	if !relayFileIDPattern.MatchString(wire.Generation) {
		return fmt.Errorf("file abort generation is invalid")
	}

	active := policy.active
	if active != nil && active.fileID == wire.FileID && active.generation == wire.Generation {
		policy.active = nil
	}
	return nil
}

func (policy *relayFilePolicy) acceptBinary(data []byte) error {
	if policy.active == nil {
		return fmt.Errorf("file chunk arrived without an active declaration")
	}
	frame, err := parseRelayFileChunkFrame(data)
	if err != nil {
		return err
	}
	active := policy.active
	if frame.Header.FileID != active.fileID {
		return fmt.Errorf("file frame ID does not match the active declaration")
	}
	if frame.Header.TotalChunks != active.totalChunks {
		return fmt.Errorf("file frame chunk count does not match the active declaration")
	}
	if frame.Header.ChunkIndex != active.nextChunk {
		return fmt.Errorf("file frame chunk index is not contiguous")
	}
	if frame.Header.ByteLength > active.size-active.receivedBytes {
		return fmt.Errorf("file frame cumulative bytes exceed the declared size")
	}
	expectedLength := active.chunkSize
	if frame.Header.ChunkIndex == active.totalChunks-1 {
		expectedLength = active.size - frame.Header.ChunkIndex*active.chunkSize
	}
	if frame.Header.ByteLength != expectedLength {
		return fmt.Errorf("file frame payload length does not match the declared layout")
	}

	active.receivedBytes += frame.Header.ByteLength
	active.nextChunk++
	if active.nextChunk == active.totalChunks {
		if active.receivedBytes != active.size {
			return fmt.Errorf("completed file bytes do not match the declared size")
		}
		policy.active = nil
	}
	return nil
}

func parseRelayFileMetadata(data []byte, maxFileBytes int64) (*relayFileDeclaration, error) {
	var wire relayFileMetadataWire
	if err := json.Unmarshal(data, &wire); err != nil {
		return nil, fmt.Errorf("file metadata is invalid JSON: %w", err)
	}
	protocol, err := parseRelaySafeInteger(wire.ProtocolVersion, "protocol version")
	if err != nil || protocol != relayProtocolVersion {
		return nil, fmt.Errorf("file metadata protocol version must be 2")
	}
	if !relayFileIDPattern.MatchString(wire.ID) {
		return nil, fmt.Errorf("file metadata ID is invalid")
	}
	if !relayFileIDPattern.MatchString(wire.Generation) {
		return nil, fmt.Errorf("file metadata generation is invalid")
	}
	if wire.Name == "" || !utf8.ValidString(wire.Name) || len([]byte(wire.Name)) > 1024 {
		return nil, fmt.Errorf("file metadata name is invalid")
	}
	if !utf8.ValidString(wire.Type) || len([]byte(wire.Type)) > 255 || bytes.IndexByte([]byte(wire.Type), 0) >= 0 {
		return nil, fmt.Errorf("file metadata MIME type is invalid")
	}
	size, err := parseRelaySafeInteger(wire.Size, "file size")
	if err != nil {
		return nil, err
	}
	if maxFileBytes > 0 && size > maxFileBytes {
		return nil, fmt.Errorf("file size exceeds the configured relay limit")
	}
	chunkSize, err := parseRelaySafeInteger(wire.ChunkSize, "chunk size")
	if err != nil || chunkSize < relayMinFileChunkSize || chunkSize > relayMaxFileChunkSize || chunkSize%relayFileChunkGranularity != 0 {
		return nil, fmt.Errorf("file metadata chunk size is outside the negotiated range")
	}
	totalChunks, err := parseRelaySafeInteger(wire.TotalChunks, "total chunks")
	if err != nil {
		return nil, err
	}
	expectedChunks := size / chunkSize
	if size%chunkSize != 0 {
		expectedChunks++
	}
	if totalChunks != expectedChunks {
		return nil, fmt.Errorf("file metadata chunk count does not match its size")
	}
	if wire.Resume == nil {
		return nil, fmt.Errorf("file metadata resume flag is required")
	}
	startChunk, err := parseRelaySafeInteger(wire.StartChunk, "start chunk")
	if err != nil || startChunk > totalChunks {
		return nil, fmt.Errorf("file metadata start chunk is invalid")
	}
	if !*wire.Resume && startChunk != 0 {
		return nil, fmt.Errorf("non-resume file metadata must start at chunk zero")
	}
	if !relaySHA256Pattern.MatchString(wire.StartIntegrityHash) {
		return nil, fmt.Errorf("file metadata integrity hash is invalid")
	}
	if startChunk == 0 && wire.StartIntegrityHash != relayInitialIntegrityHash {
		return nil, fmt.Errorf("file metadata at chunk zero must use the initial integrity hash")
	}
	receivedBytes := startChunk * chunkSize
	if receivedBytes > size {
		receivedBytes = size
	}
	startBytes, err := parseRelaySafeInteger(wire.StartBytes, "start bytes")
	if err != nil || startBytes != receivedBytes {
		return nil, fmt.Errorf("file metadata start bytes do not match its chunk checkpoint")
	}
	if wire.AwaitingCompletion == nil {
		return nil, fmt.Errorf("file metadata awaiting completion flag is required")
	}
	if *wire.AwaitingCompletion && startChunk != totalChunks {
		return nil, fmt.Errorf("file metadata awaiting completion requires all chunks")
	}
	if !*wire.Resume && *wire.AwaitingCompletion {
		return nil, fmt.Errorf("new file metadata cannot await completion")
	}
	return &relayFileDeclaration{
		fileID:        wire.ID,
		generation:    wire.Generation,
		size:          size,
		totalChunks:   totalChunks,
		chunkSize:     chunkSize,
		nextChunk:     startChunk,
		receivedBytes: receivedBytes,
	}, nil
}

func parseRelaySafeInteger(value json.Number, field string) (int64, error) {
	text := value.String()
	if !relayDecimalPattern.MatchString(text) {
		return 0, fmt.Errorf("%s must be a non-negative integer", field)
	}
	parsed, err := strconv.ParseInt(text, 10, 64)
	if err != nil || parsed > relayMaxSafeInteger {
		return 0, fmt.Errorf("%s exceeds the safe integer range", field)
	}
	return parsed, nil
}
