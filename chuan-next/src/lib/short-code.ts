/**
 * 短链接编码/解码工具
 * 
 * 将 (type, mode, roomCode) 压缩为 6 位 base62 短码，用于生成短链接。
 * 
 * 算法原理：
 * - type (webrtc|message|desktop) → 0-2 (3种)
 * - mode (send|receive) → 0-1 (2种)
 * - roomCode: 6位，字符集 "123456789ABCDEFGHIJKLMNPQRSTUVWXYZ" (33字符)
 * - 总信息量: 3 × 2 × 33^6 ≈ 7.75 × 10^9
 * - base62 编码: 62^6 ≈ 5.68 × 10^10 > 7.75 × 10^9 ✓
 * 
 * 编码过程: (type, mode, roomCode) → 整数值 → base62 字符串(6位)
 * 解码过程: base62 字符串 → 整数值 → (type, mode, roomCode)
 */

// 房间码使用的字符集（与后端 generatePickupCode 一致）
const ROOM_CHARSET = '123456789ABCDEFGHIJKLMNPQRSTUVWXYZ';
const ROOM_BASE = ROOM_CHARSET.length; // 33

// base62 编码字符集
const BASE62_CHARSET = '0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz';
const BASE62 = BASE62_CHARSET.length; // 62

// 类型映射
const TYPE_MAP: Record<string, number> = {
  webrtc: 0,
  message: 1,
  desktop: 2,
};

const TYPE_REVERSE: Record<number, string> = {
  0: 'webrtc',
  1: 'message',
  2: 'desktop',
};

// 模式映射
const MODE_MAP: Record<string, number> = {
  send: 0,
  receive: 1,
};

const MODE_REVERSE: Record<number, string> = {
  0: 'send',
  1: 'receive',
};

// 短码长度
const SHORT_CODE_LENGTH = 6;

/**
 * 将房间码字符串转换为数值
 * 将每个字符在 ROOM_CHARSET 中的索引视为 33 进制的一位
 */
function roomCodeToNumber(roomCode: string): number {
  let value = 0;
  for (let i = 0; i < roomCode.length; i++) {
    const charIndex = ROOM_CHARSET.indexOf(roomCode[i]);
    if (charIndex === -1) {
      throw new Error(`Invalid room code character: ${roomCode[i]}`);
    }
    value = value * ROOM_BASE + charIndex;
  }
  return value;
}

/**
 * 将数值转换回房间码字符串
 */
function numberToRoomCode(num: number, length: number = 6): string {
  const chars: string[] = [];
  let remaining = num;
  for (let i = 0; i < length; i++) {
    chars.unshift(ROOM_CHARSET[remaining % ROOM_BASE]);
    remaining = Math.floor(remaining / ROOM_BASE);
  }
  return chars.join('');
}

/**
 * 将数值编码为 base62 字符串
 */
function numberToBase62(num: number, minLength: number = SHORT_CODE_LENGTH): string {
  if (num === 0) return BASE62_CHARSET[0].repeat(minLength);
  
  const chars: string[] = [];
  let remaining = num;
  while (remaining > 0) {
    chars.unshift(BASE62_CHARSET[remaining % BASE62]);
    remaining = Math.floor(remaining / BASE62);
  }
  
  // 左侧补 '0'（base62的零字符）到最小长度
  while (chars.length < minLength) {
    chars.unshift(BASE62_CHARSET[0]);
  }
  
  return chars.join('');
}

/**
 * 将 base62 字符串解码为数值
 */
function base62ToNumber(str: string): number {
  let value = 0;
  for (let i = 0; i < str.length; i++) {
    const charIndex = BASE62_CHARSET.indexOf(str[i]);
    if (charIndex === -1) {
      throw new Error(`Invalid base62 character: ${str[i]}`);
    }
    value = value * BASE62 + charIndex;
  }
  return value;
}

export interface ShortCodeParams {
  type: string;   // 'webrtc' | 'message' | 'desktop'
  mode: string;   // 'send' | 'receive'
  code: string;   // 6位房间码
}

/**
 * 编码：将 (type, mode, roomCode) 压缩为 6 位短码
 * 
 * 编码公式: value = typeIndex * 2 * 33^6 + modeIndex * 33^6 + roomCodeValue
 * 然后将 value 转为 base62
 */
export function encodeShortCode(params: ShortCodeParams): string {
  const typeIndex = TYPE_MAP[params.type];
  const modeIndex = MODE_MAP[params.mode];
  
  if (typeIndex === undefined) throw new Error(`Unknown type: ${params.type}`);
  if (modeIndex === undefined) throw new Error(`Unknown mode: ${params.mode}`);
  
  const roomValue = roomCodeToNumber(params.code.toUpperCase());
  const maxRoomValue = Math.pow(ROOM_BASE, 6); // 33^6
  
  const totalValue = (typeIndex * 2 + modeIndex) * maxRoomValue + roomValue;
  
  return numberToBase62(totalValue, SHORT_CODE_LENGTH);
}

/**
 * 解码：将 6 位短码还原为 (type, mode, roomCode)
 */
export function decodeShortCode(shortCode: string): ShortCodeParams | null {
  try {
    const totalValue = base62ToNumber(shortCode);
    const maxRoomValue = Math.pow(ROOM_BASE, 6); // 33^6
    
    const roomValue = totalValue % maxRoomValue;
    const prefixValue = Math.floor(totalValue / maxRoomValue);
    
    const typeIndex = Math.floor(prefixValue / 2);
    const modeIndex = prefixValue % 2;
    
    if (typeIndex > 2 || typeIndex < 0) return null;
    if (modeIndex > 1 || modeIndex < 0) return null;
    
    const type = TYPE_REVERSE[typeIndex];
    const mode = MODE_REVERSE[modeIndex];
    const code = numberToRoomCode(roomValue);
    
    if (!type || !mode) return null;
    
    return { type, mode, code };
  } catch {
    return null;
  }
}

/**
 * 生成短链接
 * @param origin - window.location.origin
 * @param params - { type, mode, code }
 * @returns 短链接 URL
 */
export function generateShortUrl(origin: string, params: ShortCodeParams): string {
  const shortCode = encodeShortCode(params);
  return `${origin}/s/${shortCode}`;
}
