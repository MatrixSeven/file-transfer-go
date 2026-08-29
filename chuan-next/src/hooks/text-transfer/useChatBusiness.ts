import { useState, useCallback, useRef, useEffect } from 'react';
import type { WebRTCConnection, WebRTCMessage } from '../connection/types';
import {
  MAX_CHAT_IMAGE_BYTES,
  BlobUrlRegistry,
  CHAT_IMAGE_CHUNK_ENCODED_BYTES,
  ChatAckWaiterRegistry,
  InboundChatRegistry,
  buildChatImagePayloads,
  deliverChatImage,
  deliverChatText,
  generateChatMessageId,
  receiveImageChunk,
  receiveText,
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

const CHANNEL_NAME = 'chat';
const TYPING_TIMEOUT_MS = 2_000;
const PEER_TYPING_TIMEOUT_MS = 5_000;

export function useChatBusiness(connection: WebRTCConnection) {
  const [messages, setMessages] = useState<ChatMessage[]>([]);
  const [peerTyping, setPeerTyping] = useState(false);
  const connectionRef = useRef(connection);
  connectionRef.current = connection;

  const mountedRef = useRef(true);
  const lifecycleRef = useRef(0);
  const blobUrlsRef = useRef(new BlobUrlRegistry());
  const typingTimeoutRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const peerTypingTimeoutRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const ackWaitersRef = useRef<ChatAckWaiterRegistry | null>(null);
  if (!ackWaitersRef.current) ackWaitersRef.current = new ChatAckWaiterRegistry();

  const inboundRef = useRef<InboundChatRegistry | null>(null);
  if (!inboundRef.current) {
    inboundRef.current = new InboundChatRegistry({
      onImageTimeout: (id, transportEpoch) => {
        if (!mountedRef.current) return;
        setMessages(previous => previous.filter(message => message.id !== id));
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

  const updateOutgoingStatus = useCallback((id: string, status: ChatDeliveryStatus, lifecycle: number) => {
    if (!mountedRef.current || lifecycleRef.current !== lifecycle) return;
    setMessages(previous => previous.map(message => (
      message.id === id ? { ...message, status } : message
    )));
  }, []);

  const sendAck = useCallback((kind: 'text' | 'image', ack: ChatAckPayload, expectedEpoch: number) => {
    return connectionRef.current.sendMessage({
      type: kind === 'text' ? 'chat-text-ack' : 'chat-image-ack',
      payload: ack,
    }, CHANNEL_NAME, expectedEpoch);
  }, []);

  const handleMessage = useCallback((message: WebRTCMessage) => {
    if (!mountedRef.current) return;
    const currentConnection = connectionRef.current;
    const transportEpoch = currentConnection.transportEpoch;

    switch (message.type) {
      case 'chat-text':
        receiveText(message.payload, inboundRef.current!, {
          commit: payload => {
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
              error: error instanceof Error ? error.message.slice(0, 1_024) : 'image rejected',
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
            setMessages(previous => previous.map(existing => (
              existing.id === start.id
                ? { ...existing, content: blobUrl, status: 'sent' }
                : existing
            )));
          },
          acknowledge: ack => { sendAck('image', ack, transportEpoch); },
          reject: id => {
            setMessages(previous => previous.filter(existing => existing.id !== id));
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
          peerTypingTimeoutRef.current = setTimeout(() => {
            peerTypingTimeoutRef.current = null;
            if (mountedRef.current) setPeerTyping(false);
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
      setMessages(previous => previous.filter(message => !aborted.has(message.id)));
    }
  }, [connection.transportEpoch]);

  const sendTextMessage = useCallback((text: string): boolean => {
    const trimmed = text.trim();
    const currentConnection = connectionRef.current;
    if (!trimmed || !currentConnection.isPeerConnected) return false;

    const id = generateChatMessageId('msg');
    const timestamp = Date.now();
    const transportEpoch = currentConnection.transportEpoch;
    const lifecycle = lifecycleRef.current;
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
      isActive: () => mountedRef.current && lifecycleRef.current === lifecycle,
      onStatus: status => updateOutgoingStatus(id, status, lifecycle),
    }).catch(() => updateOutgoingStatus(id, 'failed', lifecycle));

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
    const lifecycle = lifecycleRef.current;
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
        const buffer = await file.arrayBuffer();
        if (
          !mountedRef.current ||
          lifecycleRef.current !== lifecycle ||
          connectionRef.current.transportEpoch !== transportEpoch
        ) {
          updateOutgoingStatus(id, 'failed', lifecycle);
          return;
        }
        const payloads = buildChatImagePayloads(id, file, new Uint8Array(buffer), timestamp);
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
          isActive: () => mountedRef.current && lifecycleRef.current === lifecycle,
          onStatus: status => updateOutgoingStatus(id, status, lifecycle),
        });
      } catch (error) {
        console.error('[Chat] 图片发送失败:', error);
        updateOutgoingStatus(id, 'failed', lifecycle);
      }
    })();
    return true;
  }, [updateOutgoingStatus]);

  const sendTypingStatus = useCallback(() => {
    const currentConnection = connectionRef.current;
    if (!currentConnection.isPeerConnected) return;
    const transportEpoch = currentConnection.transportEpoch;
    const lifecycle = lifecycleRef.current;
    currentConnection.sendMessage({
      type: 'chat-typing',
      payload: { typing: true },
    }, CHANNEL_NAME, transportEpoch);

    if (typingTimeoutRef.current) clearTimeout(typingTimeoutRef.current);
    typingTimeoutRef.current = setTimeout(() => {
      typingTimeoutRef.current = null;
      if (
        !mountedRef.current ||
        lifecycleRef.current !== lifecycle ||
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
    lifecycleRef.current += 1;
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

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      lifecycleRef.current += 1;
      ackWaitersRef.current!.clear();
      inboundRef.current!.clear();
      if (typingTimeoutRef.current) clearTimeout(typingTimeoutRef.current);
      if (peerTypingTimeoutRef.current) clearTimeout(peerTypingTimeoutRef.current);
      typingTimeoutRef.current = null;
      peerTypingTimeoutRef.current = null;
      revokeBlobUrls();
    };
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
