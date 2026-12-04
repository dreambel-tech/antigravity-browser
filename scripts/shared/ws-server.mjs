/**
 * Minimal, zero-dependency RFC 6455 WebSocket server implementation.
 * Uses only Node.js built-ins (node:crypto, node:events).
 */

import crypto from 'node:crypto';
import { EventEmitter } from 'node:events';

export const WEBSOCKET_GUID = '258EAFA5-E914-47DA-95CA-C5AB0DC85B11';
const MAX_FRAME_SIZE_BYTES = 16 * 1024 * 1024;
const MAX_MESSAGE_SIZE_BYTES = 16 * 1024 * 1024;

export const OPCODE = {
  CONTINUATION: 0x0,
  TEXT: 0x1,
  BINARY: 0x2,
  CLOSE: 0x8,
  PING: 0x9,
  PONG: 0xa,
};

/**
 * Computes the Sec-WebSocket-Accept header value per RFC 6455 Section 4.2.2.
 * @param {string} secWebSocketKey
 * @returns {string}
 */
export function computeAcceptKey(secWebSocketKey) {
  return crypto
    .createHash('sha1')
    .update(`${secWebSocketKey}${WEBSOCKET_GUID}`, 'utf8')
    .digest('base64');
}

/**
 * Encodes an unmasked server-to-client WebSocket frame.
 * @param {number} opcode
 * @param {Buffer} [payload]
 * @returns {Buffer}
 */
export function encodeFrame(opcode, payload = Buffer.alloc(0)) {
  const data = Buffer.isBuffer(payload) ? payload : Buffer.from(payload);
  const length = data.length;

  let header;
  if (length < 126) {
    header = Buffer.allocUnsafe(2);
    header[0] = 0x80 | (opcode & 0x0f);
    header[1] = length;
  } else if (length < 65536) {
    header = Buffer.allocUnsafe(4);
    header[0] = 0x80 | (opcode & 0x0f);
    header[1] = 126;
    header.writeUInt16BE(length, 2);
  } else {
    header = Buffer.allocUnsafe(10);
    header[0] = 0x80 | (opcode & 0x0f);
    header[1] = 127;
    header.writeBigUInt64BE(BigInt(length), 2);
  }

  return Buffer.concat([header, data]);
}

/**
 * Server-side WebSocket connection wrapping a net.Socket after HTTP 101 upgrade.
 */
export class WsConnection extends EventEmitter {
  /**
   * @param {import('node:net').Socket} socket
   * @param {Buffer} [initialHead]
   */
  constructor(socket, initialHead = Buffer.alloc(0)) {
    super();
    this.socket = socket;
    this.buffer = Buffer.alloc(0);
    this.closed = false;
    this.closeSent = false;
    this.fragmentOpcode = null;
    this.fragmentChunks = [];
    this.fragmentBytes = 0;

    socket.on('data', (chunk) => this.#onData(chunk));
    socket.on('error', (err) => {
      if (!this.closed) {
        this.emit('error', err);
      }
    });
    socket.on('close', () => {
      if (!this.closed) {
        this.closed = true;
        this.emit('close', { code: 1006, reason: '' });
      }
    });

    if (initialHead.length > 0) {
      this.#onData(initialHead);
    }
  }

  /**
   * Sends a UTF-8 text frame.
   * @param {string} text
   */
  sendText(text) {
    if (this.closed || this.socket.destroyed) {
      return;
    }
    const payload = Buffer.from(String(text), 'utf8');
    this.socket.write(encodeFrame(OPCODE.TEXT, payload));
  }

  /**
   * Serializes an object as JSON and sends it as a UTF-8 text frame.
   * @param {unknown} payload
   */
  sendJson(payload) {
    this.sendText(JSON.stringify(payload));
  }

  /**
   * Sends a WebSocket Ping frame.
   * @param {Buffer|string} [payload]
   */
  ping(payload = Buffer.alloc(0)) {
    if (this.closed || this.socket.destroyed) {
      return;
    }
    const buf = Buffer.isBuffer(payload) ? payload : Buffer.from(String(payload), 'utf8');
    this.socket.write(encodeFrame(OPCODE.PING, buf.subarray(0, 125)));
  }

  /**
   * Closes the WebSocket connection with an optional RFC 6455 status code.
   * @param {number} [code]
   * @param {string} [reason]
   */
  close(code = 1000, reason = '') {
    if (this.closed) {
      return;
    }
    if (!this.closeSent && !this.socket.destroyed) {
      this.closeSent = true;
      const reasonBuf = Buffer.from(String(reason), 'utf8').subarray(0, 123);
      const payload = Buffer.allocUnsafe(2 + reasonBuf.length);
      payload.writeUInt16BE(code, 0);
      reasonBuf.copy(payload, 2);
      this.socket.write(encodeFrame(OPCODE.CLOSE, payload), () => {
        if (!this.socket.destroyed) {
          this.socket.end();
        }
      });
    }
    this.closed = true;
    this.emit('close', { code, reason });
  }

  /**
   * @param {Buffer} chunk
   */
  #onData(chunk) {
    if (this.closed) {
      return;
    }
    this.buffer = this.buffer.length === 0 ? chunk : Buffer.concat([this.buffer, chunk]);

    while (this.buffer.length >= 2 && !this.closed) {
      const firstByte = this.buffer[0];
      const secondByte = this.buffer[1];

      const fin = (firstByte & 0x80) !== 0;
      const rsv = firstByte & 0x70;
      const opcode = firstByte & 0x0f;
      const masked = (secondByte & 0x80) !== 0;
      let payloadLength = secondByte & 0x7f;
      let offset = 2;

      if (rsv !== 0) {
        this.close(1002, 'Unsupported RSV bits');
        return;
      }

      if (!masked) {
        this.close(1002, 'Client frames must be masked');
        return;
      }

      if (payloadLength === 126) {
        if (this.buffer.length < offset + 2) return;
        payloadLength = this.buffer.readUInt16BE(offset);
        offset += 2;
      } else if (payloadLength === 127) {
        if (this.buffer.length < offset + 8) return;
        const bigLen = this.buffer.readBigUInt64BE(offset);
        if (bigLen > BigInt(MAX_FRAME_SIZE_BYTES)) {
          this.close(1009, 'Frame exceeds 16 MB limit');
          return;
        }
        payloadLength = Number(bigLen);
        offset += 8;
      }

      if (payloadLength > MAX_FRAME_SIZE_BYTES) {
        this.close(1009, 'Frame exceeds 16 MB limit');
        return;
      }

      const maskEnd = offset + 4;
      const frameEnd = maskEnd + payloadLength;
      if (this.buffer.length < frameEnd) {
        return;
      }

      const maskKey = this.buffer.subarray(offset, maskEnd);
      const maskedPayload = this.buffer.subarray(maskEnd, frameEnd);
      const payload = Buffer.allocUnsafe(payloadLength);
      for (let i = 0; i < payloadLength; i += 1) {
        payload[i] = maskedPayload[i] ^ maskKey[i & 3];
      }

      this.buffer = this.buffer.subarray(frameEnd);
      this.#handleFrame(fin, opcode, payload);
    }
  }

  /**
   * @param {boolean} fin
   * @param {number} opcode
   * @param {Buffer} payload
   */
  #handleFrame(fin, opcode, payload) {
    // Control frames (0x8..0xA) must not be fragmented and have <= 125 payload bytes.
    if (opcode >= 0x8) {
      if (!fin || payload.length > 125) {
        this.close(1002, 'Invalid control frame');
        return;
      }
      if (opcode === OPCODE.CLOSE) {
        const code = payload.length >= 2 ? payload.readUInt16BE(0) : 1000;
        const reason = payload.length > 2 ? payload.subarray(2).toString('utf8') : '';
        this.close(code, reason);
        return;
      }
      if (opcode === OPCODE.PING) {
        if (!this.socket.destroyed) {
          this.socket.write(encodeFrame(OPCODE.PONG, payload));
        }
        return;
      }
      if (opcode === OPCODE.PONG) {
        this.emit('pong', payload);
        return;
      }
      this.close(1003, 'Unknown control opcode');
      return;
    }

    if (opcode === OPCODE.TEXT || opcode === OPCODE.BINARY) {
      if (this.fragmentOpcode !== null) {
        this.close(1002, 'Unexpected new data frame before continuation finished');
        return;
      }
      if (fin) {
        this.#dispatchMessage(opcode, payload);
        return;
      }
      this.fragmentOpcode = opcode;
      this.fragmentChunks = [payload];
      this.fragmentBytes = payload.length;
      if (this.fragmentBytes > MAX_MESSAGE_SIZE_BYTES) {
        this.close(1009, 'Message exceeds 16 MB limit');
      }
      return;
    }

    if (opcode === OPCODE.CONTINUATION) {
      if (this.fragmentOpcode === null) {
        this.close(1002, 'Unexpected continuation frame');
        return;
      }
      this.fragmentBytes += payload.length;
      if (this.fragmentBytes > MAX_MESSAGE_SIZE_BYTES) {
        this.close(1009, 'Message exceeds 16 MB limit');
        return;
      }
      this.fragmentChunks.push(payload);
      if (fin) {
        const completeOpcode = this.fragmentOpcode;
        const completePayload = Buffer.concat(this.fragmentChunks);
        this.fragmentOpcode = null;
        this.fragmentChunks = [];
        this.fragmentBytes = 0;
        this.#dispatchMessage(completeOpcode, completePayload);
      }
      return;
    }

    this.close(1003, 'Unsupported data opcode');
  }

  /**
   * @param {number} opcode
   * @param {Buffer} payload
   */
  #dispatchMessage(opcode, payload) {
    if (opcode === OPCODE.TEXT) {
      this.emit('message', payload.toString('utf8'));
    } else {
      this.emit('binary', payload);
    }
  }
}

/**
 * Validates and completes an HTTP/1.1 WebSocket upgrade handshake.
 * Returns null (and writes a 400 response) if headers are invalid.
 *
 * @param {import('node:http').IncomingMessage} req
 * @param {import('node:net').Socket} socket
 * @param {Buffer} head
 * @returns {WsConnection | null}
 */
export function upgradeToWebSocket(req, socket, head) {
  const upgradeHeader = String(req.headers.upgrade ?? '').toLowerCase();
  const secKey = req.headers['sec-websocket-key'];

  if (upgradeHeader !== 'websocket' || typeof secKey !== 'string' || !secKey.trim()) {
    socket.write('HTTP/1.1 400 Bad Request\r\nConnection: close\r\n\r\n');
    socket.destroy();
    return null;
  }

  const acceptKey = computeAcceptKey(secKey.trim());
  const headers = [
    'HTTP/1.1 101 Switching Protocols',
    'Upgrade: websocket',
    'Connection: Upgrade',
    `Sec-WebSocket-Accept: ${acceptKey}`,
    '\r\n',
  ];
  socket.write(headers.join('\r\n'));

  return new WsConnection(socket, head);
}
