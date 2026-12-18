interface Uint8ArrayWithBase64 extends Uint8Array {
  toBase64?: () => string;
}

function fallbackArrayBufferToBase64(bytes: Uint8Array): string {
  const CHUNK = 0x8000;
  let bin = '';
  for (let i = 0; i < bytes.length; i += CHUNK) {
    bin += String.fromCharCode(...bytes.subarray(i, i + CHUNK));
  }
  return btoa(bin);
}

export function arrayBufferToBase64(buffer: ArrayBuffer): string {
  const bytes = new Uint8Array(buffer) as Uint8ArrayWithBase64;
  if (typeof bytes.toBase64 === 'function') {
    return bytes.toBase64();
  }
  return fallbackArrayBufferToBase64(bytes);
}

export async function blobToBase64(blob: Blob): Promise<string> {
  const proto = Uint8Array.prototype as Uint8ArrayWithBase64;
  if (typeof proto.toBase64 === 'function') {
    return arrayBufferToBase64(await blob.arrayBuffer());
  }
  if (typeof FileReader === 'function') {
    return new Promise((resolve, reject) => {
      const reader = new FileReader();
      reader.onload = () => {
        const result = typeof reader.result === 'string' ? reader.result : '';
        const comma = result.indexOf(',');
        if (comma === -1) {
          reject(new Error('FileReader Base64 编码失败'));
          return;
        }
        resolve(result.slice(comma + 1));
      };
      reader.onerror = () => reject(reader.error ?? new Error('FileReader 读取失败'));
      reader.readAsDataURL(blob);
    });
  }
  return arrayBufferToBase64(await blob.arrayBuffer());
}

export function inferExtFromDataUrl(dataUrl: string): string {
  const m = /^data:image\/([a-zA-Z0-9+.-]+);/i.exec(dataUrl);
  const sub = m?.[1]?.toLowerCase() ?? '';
  if (sub === 'jpeg' || sub === 'jpg') return 'jpg';
  if (sub === 'webp') return 'webp';
  if (sub === 'gif') return 'gif';
  return 'png';
}
