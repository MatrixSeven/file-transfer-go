package services

import "encoding/json"

const serverControlOrigin = "chuan-server-control-v1"

func serverControlMessage(messageType string, fields map[string]interface{}) map[string]interface{} {
	message := make(map[string]interface{}, len(fields)+2)
	for key, value := range fields {
		message[key] = value
	}
	message["type"] = messageType
	message["origin"] = serverControlOrigin
	return message
}

func isReservedSignalingControlType(messageType string) bool {
	switch messageType {
	case "session-ready", "network-hint", "peer-joined", "disconnection", "error", "protocol-version-mismatch":
		return true
	default:
		return false
	}
}

func isReservedRelayControlType(messageType string) bool {
	switch messageType {
	case "relay-ready", "relay-peer-joined", "relay-peer-left", "error":
		return true
	default:
		return false
	}
}

func isReservedRelayPeerText(data []byte) bool {
	var envelope map[string]json.RawMessage
	if err := json.Unmarshal(data, &envelope); err != nil {
		return false
	}

	var messageType string
	if rawType, ok := envelope["type"]; ok {
		_ = json.Unmarshal(rawType, &messageType)
	}
	if isReservedRelayControlType(messageType) {
		return true
	}

	var origin string
	if rawOrigin, ok := envelope["origin"]; ok {
		_ = json.Unmarshal(rawOrigin, &origin)
	}
	return origin == serverControlOrigin
}
