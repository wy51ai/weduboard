import type { CapacitorConfig } from '@capacitor/cli';

// WeduBoard iPad 壳。ios.path: '.' 让 Xcode 工程直接生成在 ios/ 下；
// contentInset: 'automatic' 让 WebView 按系统安全区自动内缩（design.md 决策 7）。
const config: CapacitorConfig = {
  appId: 'com.weduboard.ipad',
  appName: 'WeduBoard',
  webDir: 'www',
  ios: {
    path: '.',
    contentInset: 'automatic',
  },
};

export default config;
