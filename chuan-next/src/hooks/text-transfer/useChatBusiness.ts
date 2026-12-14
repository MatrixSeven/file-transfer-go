import { useState, useCallback, useRef, useEffect } from 'react';
import { reportAudit } from '@/lib/audit-report';
import type { WebRTCConnection, WebRTCMessage } from '../connection/types';
import {
  MAX_CHAT_IMAGE_BYTES,
  BlobUrlRegistry,
  CHAT_IMAGE_CHUNK_ENCODED_BYTES,
  ChatAckWaiterRegistry,
  ChatLifecycleController,
  InboundChatRegistry,
  buildChatImagePayloads,
  boundedChatErrorText,
  deliverChatImage,
  deliverChatText,
  generateChatMessageId,
  mapChatMessagesByIdentity,
  readChatImageForDelivery,
  receiveImageChunk,
  receiveText,
  removeChatMessagesByIdentity,
  validateChatImageStartPayload,
  validateChatTextPayload,
  type ChatAckPayload,
  type ChatDeliveryStatus,
} from '@/lib/transfer/chatProtocol';

export interface ChatMessage {
  id: string;
  type: 'text' | 'image';
  content: string;
  timestamp: number;
  sender: 'me' | 'peer';
  status: 'sending' | 'sent' | 'failed';
  fileName?: string;
}

function auditText(connection: WebRTCConnection, action: 'text_send' | 'text_receive') {
  const room = connection.currentRoom;
  if (room) reportAudit({ room_code: room.code, role: room.role, feature_type: 'text_transfer', action });
}

const CHANNEL_NAME = 'chat';
const TYPING_TIMEOUT_MS = 2_000;
const PEER_TYPING_TIMEOUT_MS = 5_000;

export function useChatBusiness(connection: WebRTCConnection) {
  const [messages, setMessages] = useState<ChatMessage[]>([]);
  const [peerTyping, setPeerTyping] = useState(false);
  const connectionRef = useRef(connection);
  connectionRef.current = connection;

  const lifecycleRef = useRef(new ChatLifecycleController());
  const blobUrlsRef = useRef(new BlobUrlRegistry());
  const typingTimeoutRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const peerTypingTimeoutRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const ackWaitersRef = useRef<ChatAckWaiterRegistry | null>(null);
  if (!ackWaitersRef.current) ackWaitersRef.current = new ChatAckWaiterRegistry();

  const inboundRef = useRef<InboundChatRegistry | null>(null);
  if (!inboundRef.current) {
    inboundRef.current = new InboundChatRegistry({
      onImageTimeout: (id, transportEpoch) => {
        if (!lifecycleRef.current.isActive) return;
        setMessages(previous => removeChatMessagesByIdentity(previous, {
          id,
          sender: 'peer',
          type: 'image',
        }));
        connectionRef.current.sendMessage({
          type: 'chat-image-ack',
          payload: { id, success: false, error: 'image assembly timed out' },
        }, CHANNEL_NAME, transportEpoch);
      },
    });
  }

  const revokeBlobUrls = useCallback(() => {
    blobUrlsRef.current.revokeAll();
  }, []);

  const updateOutgoingStatus = useCallback((
    id: string,
    type: 'text' | 'image',
    status: ChatDeliveryStatus,
    lifecycle: number,
  ) => {
    if (!lifecycleRef.current.isCurrent(lifecycle)) return;
    if (type === 'text' && status === 'sent') auditText(connectionRef.current, 'text_send');
    setMessages(previous => mapChatMessagesByIdentity(previous, {
      id,
      sender: 'me',
      type,
    }, message => ({ ...message, status })));
  }, []);

  const sendAck = useCallback((kind: 'text' | 'image', ack: ChatAckPayload, expectedEpoch: number) => {
    return connectionRef.current.sendMessage({
      type: kind === 'text' ? 'chat-text-ack' : 'chat-image-ack',
      payload: ack,
    }, CHANNEL_NAME, expectedEpoch);
  }, []);

  useEffect(() => {
    const release = lifecycleRef.current.acquire();
    return () => {
      if (!release()) return;
      ackWaitersRef.current!.clear();
      inboundRef.current!.clear();
      if (typingTimeoutRef.current) clearTimeout(typingTimeoutRef.current);
      if (peerTypingTimeoutRef.current) clearTimeout(peerTypingTimeoutRef.current);
      typingTimeoutRef.current = null;
      peerTypingTimeoutRef.current = null;
      revokeBlobUrls();
    };
  }, [revokeBlobUrls]);

  const handleMessage = useCallback((message: WebRTCMessage) => {
    if (!lifecycleRef.current.isActive) return;
    const currentConnection = connectionRef.current;
    const transportEpoch = currentConnection.transportEpoch;

    switch (message.type) {
      case 'chat-text':
        receiveText(message.payload, inboundRef.current!, {
          commit: payload => {
            auditText(currentConnection, 'text_receive');
            setMessages(previous => [...previous, {
              id: payload.id,
              type: 'text',
              content: payload.content,
              timestamp: payload.timestamp,
              sender: 'peer',
              status: 'sent',
            }]);
          },
          acknowledge: ack => { sendAck('text', ack, transportEpoch); },
        });
        break;

      case 'chat-text-ack':
        ackWaitersRef.current!.acknowledge('text', message.payload, currentConnection.transportEpoch);
        break;

      case 'chat-image-start': {
        try {
          const start = inboundRef.current!.startImage(message.payload, transportEpoch);
          setMessages(previous => [...previous, {
            id: start.id,
            type: 'image',
            content: '',
            timestamp: start.timestamp,
            sender: 'peer',
            status: 'sending',
            fileName: start.fileName,
          }]);
        } catch (error) {
          const payload = message.payload as { id?: unknown } | null;
          if (payload && typeof payload.id === 'string' && /^[A-Za-z0-9_-]{1,128}$/.test(payload.id)) {
            sendAck('image', {
              id: payload.id,
              success: false,
              error: boundedChatErrorText(error),
            }, transportEpoch);
          }
        }
        break;
      }

      case 'chat-image-chunk':
        receiveImageChunk(message.payload, transportEpoch, inboundRef.current!, {
          commit: (start, bytes) => {
            const committedBytes = new Uint8Array(bytes.byteLength);
            committedBytes.set(bytes);
            const blob = new Blob([committedBytes.buffer], { type: start.mimeType });
            const blobUrl = URL.createObjectURL(blob);
            blobUrlsRef.current.add(blobUrl);
            setMessages(previous => mapChatMessagesByIdentity(previous, {
              id: start.id,
              sender: 'peer',
              type: 'image',
            }, existing => ({ ...existing, content: blobUrl, status: 'sent' })));
          },
          acknowledge: ack => { sendAck('image', ack, transportEpoch); },
          reject: id => {
            setMessages(previous => removeChatMessagesByIdentity(previous, {
              id,
              sender: 'peer',
              type: 'image',
            }));
          },
        });
        break;

      case 'chat-image-ack':
        ackWaitersRef.current!.acknowledge('image', message.payload, currentConnection.transportEpoch);
        break;

      case 'chat-typing': {
        const typing = (message.payload as { typing?: unknown } | null)?.typing;
        if (typeof typing !== 'boolean') break;
        setPeerTyping(typing);
        if (peerTypingTimeoutRef.current) clearTimeout(peerTypingTimeoutRef.current);
        peerTypingTimeoutRef.current = null;
        if (typing) {
          const lifecycle = lifecycleRef.current.capture();
          peerTypingTimeoutRef.current = setTimeout(() => {
            peerTypingTimeoutRef.current = null;
            if (lifecycleRef.current.isCurrent(lifecycle)) setPeerTyping(false);
          }, PEER_TYPING_TIMEOUT_MS);
        }
        break;
      }
    }
  }, [sendAck]);

  const registerMessageHandler = connection.registerMessageHandler;
  useEffect(() => registerMessageHandler(CHANNEL_NAME, handleMessage), [registerMessageHandler, handleMessage]);

  useEffect(() => {
    const currentEpoch = connection.transportEpoch;
    ackWaitersRef.current!.failChangedEpoch(currentEpoch);
    const abortedIds = inboundRef.current!.abortChangedEpoch(currentEpoch);
    if (abortedIds.length > 0) {
      const aborted = new Set(abortedIds);
      setMessages(previous => previous.filter(message => !(
        message.sender === 'peer' && message.type === 'image' && aborted.has(message.id)
      )));
    }
  }, [connection.transportEpoch]);

  const sendTextMessage = useCallback((text: string): boolean => {
    const trimmed = text.trim();
    const currentConnection = connectionRef.current;
    if (!trimmed || !currentConnection.isPeerConnected) return false;

    const id = generateChatMessageId('msg');
    const timestamp = Date.now();
    const transportEpoch = currentConnection.transportEpoch;
    const lifecycle = lifecycleRef.current.capture();
    const payload = { id, content: trimmed, timestamp };
    try {
      validateChatTextPayload(payload);
    } catch {
      return false;
    }

    setMessages(previous => [...previous, {
      id,
      type: 'text',
      content: trimmed,
      timestamp,
      sender: 'me',
      status: 'sending',
    }]);

    void deliverChatText({
      payload,
      transportEpoch,
      getTransportEpoch: () => connectionRef.current.transportEpoch,
      waiters: ackWaitersRef.current!,
      sendMessage: (wireMessage, expectedEpoch) => connectionRef.current.sendMessage(
        wireMessage,
        CHANNEL_NAME,
        expectedEpoch,
      ),
      isActive: () => lifecycleRef.current.isCurrent(lifecycle),
      onStatus: status => updateOutgoingStatus(id, 'text', status, lifecycle),
    }).catch(() => updateOutgoingStatus(id, 'text', 'failed', lifecycle));

    currentConnection.sendMessage({
      type: 'chat-typing',
      payload: { typing: false },
    }, CHANNEL_NAME, transportEpoch);
    return true;
  }, [updateOutgoingStatus]);

  const sendImage = useCallback((file: File): boolean => {
    const currentConnection = connectionRef.current;
    if (
      !file.type.startsWith('image/') ||
      file.size <= 0 ||
      file.size > MAX_CHAT_IMAGE_BYTES ||
      !currentConnection.isPeerConnected
    ) return false;

    const id = generateChatMessageId('img');
    const timestamp = Date.now();
    const transportEpoch = currentConnection.transportEpoch;
    const lifecycle = lifecycleRef.current.capture();
    const encodedBytes = 4 * Math.ceil(file.size / 3);
    try {
      validateChatImageStartPayload({
        id,
        fileName: file.name,
        fileSize: file.size,
        mimeType: file.type,
        encodedBytes,
        totalChunks: Math.ceil(encodedBytes / CHAT_IMAGE_CHUNK_ENCODED_BYTES),
        timestamp,
      });
    } catch {
      return false;
    }
    const localUrl = URL.createObjectURL(file);
    blobUrlsRef.current.add(localUrl);
    setMessages(previous => [...previous, {
      id,
      type: 'image',
      content: localUrl,
      timestamp,
      sender: 'me',
      status: 'sending',
      fileName: file.name,
    }]);

    void (async () => {
      try {
        const bytes = await readChatImageForDelivery({
          read: () => file.arrayBuffer(),
          generation: lifecycle,
          isGenerationCurrent: generation => lifecycleRef.current.isCurrent(generation),
          transportEpoch,
          getTransportEpoch: () => connectionRef.current.transportEpoch,
        });
        if (!bytes) {
          updateOutgoingStatus(id, 'image', 'failed', lifecycle);
          return;
        }
        const payloads = buildChatImagePayloads(id, file, bytes, timestamp);
        await deliverChatImage({
          ...payloads,
          transportEpoch,
          getTransportEpoch: () => connectionRef.current.transportEpoch,
          waiters: ackWaitersRef.current!,
          waitForBufferDrain: (threshold, expectedEpoch) => connectionRef.current.waitForBufferDrain(
            threshold,
            expectedEpoch,
          ),
          sendMessage: (wireMessage, expectedEpoch) => connectionRef.current.sendMessage(
            wireMessage,
            CHANNEL_NAME,
            expectedEpoch,
          ),
          isActive: () => lifecycleRef.current.isCurrent(lifecycle),
          onStatus: status => updateOutgoingStatus(id, 'image', status, lifecycle),
        });
      } catch (error) {
        console.error('[Chat] 图片发送失败:', error);
        updateOutgoingStatus(id, 'image', 'failed', lifecycle);
      }
    })();
    return true;
  }, [updateOutgoingStatus]);

  const sendTypingStatus = useCallback(() => {
    const currentConnection = connectionRef.current;
    if (!currentConnection.isPeerConnected) return;
    const transportEpoch = currentConnection.transportEpoch;
    const lifecycle = lifecycleRef.current.capture();
    currentConnection.sendMessage({
      type: 'chat-typing',
      payload: { typing: true },
    }, CHANNEL_NAME, transportEpoch);

    if (typingTimeoutRef.current) clearTimeout(typingTimeoutRef.current);
    typingTimeoutRef.current = setTimeout(() => {
      typingTimeoutRef.current = null;
      if (
        !lifecycleRef.current.isCurrent(lifecycle) ||
        connectionRef.current.transportEpoch !== transportEpoch ||
        !connectionRef.current.isPeerConnected
      ) return;
      connectionRef.current.sendMessage({
        type: 'chat-typing',
        payload: { typing: false },
      }, CHANNEL_NAME, transportEpoch);
    }, TYPING_TIMEOUT_MS);
  }, []);

  const clearMessages = useCallback(() => {
    lifecycleRef.current.clear();
    ackWaitersRef.current!.clear();
    inboundRef.current!.clear();
    if (typingTimeoutRef.current) clearTimeout(typingTimeoutRef.current);
    if (peerTypingTimeoutRef.current) clearTimeout(peerTypingTimeoutRef.current);
    typingTimeoutRef.current = null;
    peerTypingTimeoutRef.current = null;
    setPeerTyping(false);
    revokeBlobUrls();
    setMessages([]);
  }, [revokeBlobUrls]);

  return {
    messages,
    peerTyping,
    sendTextMessage,
    sendImage,
    sendTypingStatus,
    clearMessages,
    isConnected: connection.isConnected,
    isConnecting: connection.isConnecting,
    isWebSocketConnected: connection.isWebSocketConnected,
    isPeerConnected: connection.isPeerConnected,
    connectionError: connection.error,
  };
}
