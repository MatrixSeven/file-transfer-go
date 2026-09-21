package services

import (
	"bytes"
	"crypto/sha256"
	"encoding/binary"
	"encoding/hex"
	"encoding/json"
	"math"
	"strings"
	"testing"
)

func TestParseRelayMaxFileBytes(t *testing.T) {
	tests := []struct {
		name    string
		value   string
		want    int64
		wantErr bool
	}{
		{name: "zero remains unlimited", value: "0", want: 0},
		{name: "megabytes are converted without decimal rounding", value: "5", want: 5 * 1024 * 1024},
		{name: "negative is rejected", value: "-1", wantErr: true},
		{name: "fraction is rejected", value: "1.5", wantErr: true},
		{name: "whitespace is rejected", value: " 5", wantErr: true},
		{name: "overflow is rejected", value: "8796093022208", wantErr: true},
	}

	for _, tt := range tests {
		t.Run(tt.name, func(t *testing.T) {
			got, err := parseRelayMaxFileBytes(tt.value)
			if tt.wantErr {
				if err == nil {
					t.Fatalf("parseRelayMaxFileBytes(%q) returned nil error", tt.value)
				}
				return
			}
			if err != nil {
				t.Fatalf("parseRelayMaxFileBytes(%q) returned error: %v", tt.value, err)
			}
			if got != tt.want {
				t.Fatalf("parseRelayMaxFileBytes(%q) = %d, want %d", tt.value, got, tt.want)
			}
		})
	}
}

func TestParseRelayFileChunkFrameMatchesTypeScriptFixture(t *testing.T) {
	// Produced by protocolV2.ts encodeFileChunkFrame for file_123, chunk 0/1,
	// and UTF-8 payload "hello". Keeping the complete wire bytes literal catches
	// drift in magic, version, kind, byte order, JSON field names, and payload split.
	const fixtureHex = "43484e320201000000927b2266696c654964223a2266696c655f313233222c226368756e6b496e646578223a302c22746f74616c4368756e6b73223a312c22627974654c656e677468223a352c226368756e6b48617368223a2232636632346462613566623061333065323665383362326163356239653239653162313631653563316661373432356537333034333336323933386239383234227d68656c6c6f"
	fixture, err := hex.DecodeString(fixtureHex)
	if err != nil {
		t.Fatalf("decode fixture: %v", err)
	}

	frame, err := parseRelayFileChunkFrame(fixture)
	if err != nil {
		t.Fatalf("parse TypeScript fixture: %v", err)
	}
	if frame.Header.FileID != "file_123" || frame.Header.ChunkIndex != 0 || frame.Header.TotalChunks != 1 {
		t.Fatalf("parsed fixture header = %#v", frame.Header)
	}
	if frame.Header.ByteLength != 5 || frame.Header.ChunkHash != "2cf24dba5fb0a30e26e83b2ac5b9e29e1b161e5c1fa7425e73043362938b9824" {
		t.Fatalf("parsed fixture length/hash = %#v", frame.Header)
	}
	if string(frame.Payload) != "hello" {
		t.Fatalf("parsed fixture payload = %q, want hello", frame.Payload)
	}
}

func TestParseRelayFileChunkFrameRejectsMalformedFrames(t *testing.T) {
	valid := buildRelayFrameFixture(t, "file_123", 0, 1, []byte("hello"))

	tests := []struct {
		name   string
		mutate func([]byte) []byte
	}{
		{name: "short prefix", mutate: func(frame []byte) []byte { return frame[:9] }},
		{name: "wrong magic", mutate: func(frame []byte) []byte { frame[0] = 'X'; return frame }},
		{name: "wrong version", mutate: func(frame []byte) []byte { frame[4] = 1; return frame }},
		{name: "wrong kind", mutate: func(frame []byte) []byte { frame[5] = 2; return frame }},
		{name: "oversized header declaration", mutate: func(frame []byte) []byte { binary.BigEndian.PutUint32(frame[6:10], 8193); return frame }},
		{name: "truncated header", mutate: func(frame []byte) []byte { binary.BigEndian.PutUint32(frame[6:10], uint32(len(frame))); return frame }},
		{name: "invalid header json", mutate: func(frame []byte) []byte { frame[10] = '!'; return frame }},
		{name: "trailing header json", mutate: func(_ []byte) []byte {
			payload := []byte("hello")
			digest := sha256.Sum256(payload)
			header := []byte(`{"fileId":"file_123","chunkIndex":0,"totalChunks":1,"byteLength":5,"chunkHash":"` + hex.EncodeToString(digest[:]) + `"}{}`)
			frame := make([]byte, 10+len(header)+len(payload))
			copy(frame, "CHN2")
			frame[4], frame[5] = 2, 1
			binary.BigEndian.PutUint32(frame[6:10], uint32(len(header)))
			copy(frame[10:], header)
			copy(frame[10+len(header):], payload)
			return frame
		}},
		{name: "unsafe file id", mutate: func(_ []byte) []byte { return buildRelayFrameFixture(t, "../file", 0, 1, []byte("hello")) }},
		{name: "out of range chunk", mutate: func(_ []byte) []byte { return buildRelayFrameFixture(t, "file_123", 1, 1, []byte("hello")) }},
		{name: "hash mismatch", mutate: func(frame []byte) []byte { frame[len(frame)-1] ^= 0xff; return frame }},
		{name: "payload above negotiated maximum", mutate: func(_ []byte) []byte {
			return buildRelayFrameFixture(t, "file_123", 0, 1, make([]byte, relayMaxFileChunkSize+1))
		}},
	}

	for _, tt := range tests {
		t.Run(tt.name, func(t *testing.T) {
			candidate := append([]byte(nil), valid...)
			if _, err := parseRelayFileChunkFrame(tt.mutate(candidate)); err == nil {
				t.Fatal("parseRelayFileChunkFrame returned nil error")
			}
		})
	}
}

func TestRelayFilePolicyRejectsInvalidOrOversizedMetadata(t *testing.T) {
	tests := []struct {
		name     string
		maxBytes int64
		metadata map[string]interface{}
	}{
		{name: "unsafe id", metadata: validRelayMetadata("../file", 5, 1)},
		{name: "negative size", metadata: validRelayMetadata("file_123", -1, 0)},
		{name: "size above configured maximum", maxBytes: 5, metadata: validRelayMetadata("file_123", 6, 1)},
		{name: "chunk count inconsistent with size", metadata: validRelayMetadata("file_123", 60*1024+1, 1)},
		{name: "chunk size below negotiated floor", metadata: func() map[string]interface{} {
			value := validRelayMetadata("file_123", 59*1024, 1)
			value["chunkSize"] = 59 * 1024
			return value
		}()},
		{name: "chunk size is not KiB aligned", metadata: func() map[string]interface{} {
			value := validRelayMetadata("file_123", 120*1024+1, 1)
			value["chunkSize"] = 120*1024 + 1
			return value
		}()},
		{name: "chunk size above negotiated ceiling", metadata: func() map[string]interface{} {
			value := validRelayMetadata("file_123", 241*1024, 1)
			value["chunkSize"] = 241 * 1024
			return value
		}()},
		{name: "non canonical protocol", metadata: func() map[string]interface{} {
			value := validRelayMetadata("file_123", 5, 1)
			value["protocolVersion"] = 1
			return value
		}()},
		{name: "start bytes inconsistent with chunk", metadata: func() map[string]interface{} {
			value := validRelayMetadata("file_123", 5, 1)
			value["startBytes"] = 1
			return value
		}()},
		{name: "awaiting completion before all chunks", metadata: func() map[string]interface{} {
			value := validRelayMetadata("file_123", 5, 1)
			value["resume"] = true
			value["awaitingCompletion"] = true
			return value
		}()},
	}

	for _, tt := range tests {
		t.Run(tt.name, func(t *testing.T) {
			policy := relayFilePolicy{maxFileBytes: tt.maxBytes}
			if err := policy.acceptText(relayMetadataMessage(t, tt.metadata)); err == nil {
				t.Fatal("acceptText returned nil error")
			}
			if policy.active != nil {
				t.Fatalf("invalid metadata created accounting state: %#v", policy.active)
			}
		})
	}
}

func TestRelayFilePolicyRequiresSafeGeneration(t *testing.T) {
	tests := []struct {
		name       string
		generation interface{}
		remove     bool
	}{
		{name: "missing generation", remove: true},
		{name: "empty generation", generation: ""},
		{name: "unsafe generation", generation: "../generation"},
		{name: "non-string generation", generation: 7},
	}

	for _, tt := range tests {
		t.Run(tt.name, func(t *testing.T) {
			metadata := validRelayMetadata("file_123", 5, 1)
			if tt.remove {
				delete(metadata, "generation")
			} else {
				metadata["generation"] = tt.generation
			}

			policy := relayFilePolicy{}
			if err := policy.acceptText(relayMetadataMessage(t, metadata)); err == nil {
				t.Fatal("accepted metadata without a safe generation")
			}
			if policy.active != nil {
				t.Fatalf("invalid generation created accounting state: %#v", policy.active)
			}
		})
	}
}

func TestRelayFilePolicyRequiresInitialIntegrityHashAtChunkZero(t *testing.T) {
	const initialIntegrityHash = "0000000000000000000000000000000000000000000000000000000000000000"
	advancedIntegrityHash := strings.Repeat("a", 64)

	tests := []struct {
		name       string
		resume     bool
		startChunk int
		hash       string
		wantErr    bool
	}{
		{name: "fresh transfer accepts the initial hash", hash: initialIntegrityHash},
		{name: "resume from zero accepts the initial hash", resume: true, hash: initialIntegrityHash},
		{name: "fresh transfer rejects an advanced hash", hash: advancedIntegrityHash, wantErr: true},
		{name: "resume from zero rejects an advanced hash", resume: true, hash: advancedIntegrityHash, wantErr: true},
		{name: "resume after a committed chunk accepts its checkpoint hash", resume: true, startChunk: 1, hash: advancedIntegrityHash},
	}

	for _, tt := range tests {
		t.Run(tt.name, func(t *testing.T) {
			metadata := validRelayMetadata("file_123", 60*1024+1, 2)
			metadata["resume"] = tt.resume
			metadata["startChunk"] = tt.startChunk
			metadata["startBytes"] = int64(tt.startChunk) * 60 * 1024
			metadata["startIntegrityHash"] = tt.hash

			policy := relayFilePolicy{}
			err := policy.acceptText(relayMetadataMessage(t, metadata))
			if tt.wantErr {
				if err == nil {
					t.Fatal("accepted a non-initial integrity hash at chunk zero")
				}
				if policy.active != nil {
					t.Fatalf("invalid metadata created accounting state: %#v", policy.active)
				}
				return
			}
			if err != nil {
				t.Fatalf("accept valid resume metadata: %v", err)
			}
		})
	}
}

func TestRelayFilePolicyRejectsInvalidUTF8MetadataBeforeNormalization(t *testing.T) {
	data := relayMetadataMessage(t, validRelayMetadata("file_123", 5, 1))
	nameOffset := bytes.Index(data, []byte("file.bin"))
	if nameOffset < 0 {
		t.Fatal("test metadata does not contain filename fixture")
	}
	data[nameOffset] = 0xff

	policy := relayFilePolicy{}
	if err := policy.acceptText(data); err == nil {
		t.Fatal("accepted invalid UTF-8 after encoding/json replacement")
	}
	if policy.active != nil {
		t.Fatalf("invalid UTF-8 metadata created accounting state: %#v", policy.active)
	}
}

func TestRelayFilePolicyAllowsZeroByteAndUnlimitedDeclarations(t *testing.T) {
	policy := relayFilePolicy{maxFileBytes: 0}
	if err := policy.acceptText(relayMetadataMessage(t, validRelayMetadata("empty", 0, 0))); err != nil {
		t.Fatalf("accept zero-byte metadata: %v", err)
	}
	if policy.active != nil {
		t.Fatalf("zero-byte file left active binary accounting: %#v", policy.active)
	}

	large := validRelayMetadata("large", 300*1024*1024, 5120)
	if err := policy.acceptText(relayMetadataMessage(t, large)); err != nil {
		t.Fatalf("accept unlimited metadata: %v", err)
	}
}

func TestRelayFilePolicyRequiresOneDeclarationAndContiguousExactBytes(t *testing.T) {
	policy := relayFilePolicy{}
	metadata := validRelayMetadata("file_123", 60*1024+2, 2)
	if err := policy.acceptText(relayMetadataMessage(t, metadata)); err != nil {
		t.Fatalf("accept metadata: %v", err)
	}
	if err := policy.acceptText(relayMetadataMessage(t, validRelayMetadata("other", 1, 1))); err == nil {
		t.Fatal("accepted a second declaration while the first was active")
	}
	if err := policy.acceptBinary(buildRelayFrameFixture(t, "file_123", 1, 2, []byte("xx"))); err == nil {
		t.Fatal("accepted a non-contiguous first chunk")
	}

	first := make([]byte, 60*1024)
	if err := policy.acceptBinary(buildRelayFrameFixture(t, "file_123", 0, 2, first)); err != nil {
		t.Fatalf("accept first exact chunk: %v", err)
	}
	if policy.active == nil || policy.active.receivedBytes != 60*1024 || policy.active.nextChunk != 1 {
		t.Fatalf("accounting after first chunk = %#v", policy.active)
	}
	if err := policy.acceptBinary(buildRelayFrameFixture(t, "file_123", 1, 2, []byte("xy"))); err != nil {
		t.Fatalf("accept final exact chunk: %v", err)
	}
	if policy.active != nil {
		t.Fatalf("completed file left active accounting: %#v", policy.active)
	}
}

func TestRelayFilePolicyAcceptsNegotiated240KiBChunks(t *testing.T) {
	const chunkSize = int64(240 * 1024)
	policy := relayFilePolicy{}
	metadata := validRelayMetadata("file_dynamic", chunkSize+2, 2)
	metadata["chunkSize"] = chunkSize
	if err := policy.acceptText(relayMetadataMessage(t, metadata)); err != nil {
		t.Fatalf("accept dynamic metadata: %v", err)
	}
	if err := policy.acceptBinary(buildRelayFrameFixture(t, "file_dynamic", 0, 2, make([]byte, chunkSize))); err != nil {
		t.Fatalf("accept dynamic full chunk: %v", err)
	}
	if err := policy.acceptBinary(buildRelayFrameFixture(t, "file_dynamic", 1, 2, []byte("ok"))); err != nil {
		t.Fatalf("accept dynamic final chunk: %v", err)
	}
	if policy.active != nil {
		t.Fatalf("completed dynamic transfer left active accounting: %#v", policy.active)
	}
}

func TestRelayFilePolicyAbortRequiresExactActiveIdentity(t *testing.T) {
	policy := relayFilePolicy{}
	metadata := validRelayMetadata("file_123", 60*1024+2, 2)
	metadata["generation"] = "generation_a"
	if err := policy.acceptText(relayMetadataMessage(t, metadata)); err != nil {
		t.Fatalf("accept metadata: %v", err)
	}
	if err := policy.acceptBinary(buildRelayFrameFixture(t, "file_123", 0, 2, make([]byte, 60*1024))); err != nil {
		t.Fatalf("accept partial file: %v", err)
	}

	for _, abort := range []struct {
		name       string
		fileID     string
		generation string
	}{
		{name: "wrong file", fileID: "other", generation: "generation_a"},
		{name: "stale generation", fileID: "file_123", generation: "generation_old"},
	} {
		t.Run(abort.name, func(t *testing.T) {
			if err := policy.acceptText(relayFileAbortMessage(t, abort.fileID, abort.generation)); err != nil {
				t.Fatalf("ignore non-matching abort: %v", err)
			}
			if policy.active == nil || policy.active.fileID != "file_123" || policy.active.nextChunk != 1 {
				t.Fatalf("non-matching abort reset active declaration: %#v", policy.active)
			}
		})
	}

	if err := policy.acceptText(relayFileAbortMessage(t, "file_123", "generation_a")); err != nil {
		t.Fatalf("accept exact abort: %v", err)
	}
	if policy.active != nil {
		t.Fatalf("exact abort left active declaration: %#v", policy.active)
	}
}

func TestRelayFilePolicyCanRestartAfterPartialTransferAbort(t *testing.T) {
	policy := relayFilePolicy{}
	first := validRelayMetadata("file_123", 60*1024+2, 2)
	first["generation"] = "generation_a"
	if err := policy.acceptText(relayMetadataMessage(t, first)); err != nil {
		t.Fatalf("accept first metadata: %v", err)
	}
	if err := policy.acceptBinary(buildRelayFrameFixture(t, "file_123", 0, 2, make([]byte, 60*1024))); err != nil {
		t.Fatalf("accept partial first transfer: %v", err)
	}
	if err := policy.acceptText(relayFileAbortMessage(t, "file_123", "generation_a")); err != nil {
		t.Fatalf("abort first generation: %v", err)
	}

	replacement := validRelayMetadata("file_123", 2, 1)
	replacement["generation"] = "generation_b"
	if err := policy.acceptText(relayMetadataMessage(t, replacement)); err != nil {
		t.Fatalf("accept replacement metadata: %v", err)
	}
	if err := policy.acceptBinary(buildRelayFrameFixture(t, "file_123", 0, 1, []byte("ok"))); err != nil {
		t.Fatalf("complete replacement transfer: %v", err)
	}
	if policy.active != nil {
		t.Fatalf("completed replacement left active declaration: %#v", policy.active)
	}
}

func TestRelayFilePolicyRejectsCumulativeBytesAboveDeclarationWithoutAdvancing(t *testing.T) {
	policy := relayFilePolicy{}
	if err := policy.acceptText(relayMetadataMessage(t, validRelayMetadata("file_123", 5, 1))); err != nil {
		t.Fatalf("accept metadata: %v", err)
	}
	if err := policy.acceptBinary(buildRelayFrameFixture(t, "file_123", 0, 1, []byte("123456"))); err == nil {
		t.Fatal("accepted cumulative payload bytes above the declared file size")
	}
	if policy.active == nil || policy.active.receivedBytes != 0 || policy.active.nextChunk != 0 {
		t.Fatalf("rejected chunk advanced accounting: %#v", policy.active)
	}
}

func TestRelayFilePolicyRejectsFrameIdentityCountAndHashMismatch(t *testing.T) {
	tests := []struct {
		name  string
		frame func(*testing.T) []byte
	}{
		{name: "file id", frame: func(t *testing.T) []byte { return buildRelayFrameFixture(t, "other", 0, 1, []byte("hello")) }},
		{name: "chunk count", frame: func(t *testing.T) []byte { return buildRelayFrameFixture(t, "file_123", 0, 2, []byte("hello")) }},
		{name: "payload hash", frame: func(t *testing.T) []byte {
			frame := buildRelayFrameFixture(t, "file_123", 0, 1, []byte("hello"))
			frame[len(frame)-1] ^= 0xff
			return frame
		}},
	}

	for _, tt := range tests {
		t.Run(tt.name, func(t *testing.T) {
			policy := relayFilePolicy{}
			if err := policy.acceptText(relayMetadataMessage(t, validRelayMetadata("file_123", 5, 1))); err != nil {
				t.Fatalf("accept metadata: %v", err)
			}
			if err := policy.acceptBinary(tt.frame(t)); err == nil {
				t.Fatal("acceptBinary returned nil error")
			}
		})
	}
}

func TestRelayRoomReplacementRequiresSameTokenAndStaleCleanupIsIdentitySafe(t *testing.T) {
	service := &RelayService{rooms: make(map[string]*RelayRoom)}
	oldSender := &RelayClient{ID: "old", Role: "sender", ProtocolVersion: 2, Token: "same-token"}
	receiver := &RelayClient{ID: "receiver", Role: "receiver", ProtocolVersion: 2, Token: "receiver-token"}

	room, replaced, _, err := service.insertRelayClient("ROOM", oldSender)
	if err != nil || replaced != nil {
		t.Fatalf("insert old sender = replaced %#v, err %v", replaced, err)
	}
	if _, _, _, err := service.insertRelayClient("ROOM", receiver); err != nil {
		t.Fatalf("insert receiver: %v", err)
	}

	wrongToken := &RelayClient{ID: "wrong", Role: "sender", ProtocolVersion: 2, Token: "different-token"}
	if _, _, _, err := service.insertRelayClient("ROOM", wrongToken); err == nil {
		t.Fatal("different token replaced the active relay sender")
	}
	if room.Sender != oldSender {
		t.Fatalf("different-token attempt changed active sender: %#v", room.Sender)
	}

	replacement := &RelayClient{ID: "new", Role: "sender", ProtocolVersion: 2, Token: "same-token"}
	gotRoom, replaced, peer, err := service.insertRelayClient("ROOM", replacement)
	if err != nil {
		t.Fatalf("same-token replacement: %v", err)
	}
	if gotRoom != room || replaced != oldSender || peer != receiver || room.Sender != replacement {
		t.Fatalf("replacement result room=%p replaced=%#v peer=%#v active=%#v", gotRoom, replaced, peer, room.Sender)
	}

	peer, removed := service.removeRelayClient("ROOM", room, oldSender)
	if removed || peer != nil {
		t.Fatalf("stale cleanup removed active state or requested peer-left: removed=%v peer=%#v", removed, peer)
	}
	service.roomsMux.RLock()
	stored := service.rooms["ROOM"]
	service.roomsMux.RUnlock()
	if stored != room || room.Sender != replacement || room.Receiver != receiver {
		t.Fatalf("stale cleanup deleted or corrupted active room: room=%#v stored=%#v", room, stored)
	}
}

func validRelayMetadata(id string, size int64, totalChunks int64) map[string]interface{} {
	return map[string]interface{}{
		"protocolVersion":    2,
		"id":                 id,
		"generation":         "generation_default",
		"name":               "file.bin",
		"size":               size,
		"type":               "application/octet-stream",
		"chunkSize":          60 * 1024,
		"totalChunks":        totalChunks,
		"resume":             false,
		"startChunk":         0,
		"startBytes":         0,
		"startIntegrityHash": "0000000000000000000000000000000000000000000000000000000000000000",
		"awaitingCompletion": false,
	}
}

func relayFileAbortMessage(t *testing.T, fileID, generation string) []byte {
	t.Helper()
	data, err := json.Marshal(map[string]interface{}{
		"type":    "file-abort",
		"channel": "file-transfer",
		"payload": map[string]interface{}{
			"fileId":     fileID,
			"generation": generation,
		},
	})
	if err != nil {
		t.Fatalf("marshal file abort: %v", err)
	}
	return data
}

func relayMetadataMessage(t *testing.T, metadata map[string]interface{}) []byte {
	t.Helper()
	data, err := json.Marshal(map[string]interface{}{
		"type":    "file-metadata",
		"channel": "file-transfer",
		"payload": metadata,
	})
	if err != nil {
		t.Fatalf("marshal metadata: %v", err)
	}
	return data
}

func buildRelayFrameFixture(t *testing.T, fileID string, chunkIndex, totalChunks int64, payload []byte) []byte {
	t.Helper()
	digest := sha256.Sum256(payload)
	header, err := json.Marshal(map[string]interface{}{
		"fileId":      fileID,
		"chunkIndex":  chunkIndex,
		"totalChunks": totalChunks,
		"byteLength":  len(payload),
		"chunkHash":   hex.EncodeToString(digest[:]),
	})
	if err != nil {
		t.Fatalf("marshal frame header: %v", err)
	}
	if len(header) > math.MaxUint32 {
		t.Fatal("test header unexpectedly exceeds uint32")
	}
	frame := make([]byte, 10+len(header)+len(payload))
	copy(frame[:4], []byte("CHN2"))
	frame[4] = 2
	frame[5] = 1
	binary.BigEndian.PutUint32(frame[6:10], uint32(len(header)))
	copy(frame[10:], header)
	copy(frame[10+len(header):], payload)
	return frame
}
