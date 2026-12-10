/**
 * CpStorage 正式環境實作（firebase-admin/storage）。
 * 只在 Functions 執行期用；模擬器測試注入假的實作（介面見 context.ts 的 CpStorage）。
 * 動態 import 才能避免所有賽事函式冷啟動多載一包 storage SDK。
 */
import type { App } from 'firebase-admin/app';
import type { CpStorage } from './context.js';

export function adminStorage(app: App, buckets: readonly string[]): CpStorage {
  const getBucket = async (name: string) => {
    const { getStorage } = await import('firebase-admin/storage');
    return getStorage(app).bucket(name);
  };
  return {
    buckets,
    async stat(bucket, path) {
      const b = await getBucket(bucket);
      try {
        const [meta] = await b.file(path).getMetadata();
        const size = Number(meta.size);
        const contentType = typeof meta.contentType === 'string' ? meta.contentType : null;
        const contentEncoding = typeof meta.contentEncoding === 'string' && meta.contentEncoding !== '' ? meta.contentEncoding : null;
        return { size, contentType, contentEncoding };
      } catch (err) {
        const e = err as { code?: number | string };
        if (e && (e.code === 404 || e.code === '404')) return null;
        throw err;
      }
    },
    async readRange(bucket, path, start, end) {
      const b = await getBucket(bucket);
      const [data] = await b.file(path).download({ start, end });
      return data;
    },
    async *stream(bucket, path) {
      const b = await getBucket(bucket);
      const rs = b.file(path).createReadStream();
      for await (const chunk of rs) {
        yield chunk as Buffer;
      }
    },
    async copy(bucket, from, to, meta) {
      const b = await getBucket(bucket);
      const src = b.file(from);
      const dest = b.file(to);
      await src.copy(dest);
      // GCS PATCH 以 null 清除欄位；型別定義不收 null，所以轉型。
      await dest.setMetadata({
        contentType: meta.contentType,
        contentDisposition: meta.contentDisposition,
        cacheControl: meta.cacheControl,
        // 上傳端自訂的中繼資料不帶到公開檔
        contentEncoding: null,
        contentLanguage: null,
        metadata: null
      } as unknown as Parameters<typeof dest.setMetadata>[0]);
    },
    async remove(bucket, path) {
      const b = await getBucket(bucket);
      await b.file(path).delete({ ignoreNotFound: true });
    },
    async removePrefix(bucket, prefix) {
      const b = await getBucket(bucket);
      await b.deleteFiles({ prefix, force: true });
    }
  };
}
