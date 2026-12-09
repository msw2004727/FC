import { defineConfig } from 'vitest/config';

// 賽事全流程模擬劇本（模擬器，asia-main＋(default) 兩庫）。由 `npm run test:sim` 經 firebase emulators:exec 啟動。
// 與 test-emu 同一模擬器設定；每個劇本檔開頭清兩庫，所以不能平行跑檔案。
export default defineConfig({
  test: {
    include: ['test-sim/**/*.test.ts'],
    fileParallelism: false,
    testTimeout: 120000,
    hookTimeout: 60000
  }
});
