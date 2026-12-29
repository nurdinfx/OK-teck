import type { CapacitorConfig } from '@capacitor/cli';

const config: CapacitorConfig = {
  appId: 'com.oktech.posonline',
  appName: 'OK TECH POS',
  webDir: 'dist',
  androidScheme: 'https',
  server: {
    allowNavigation: ['hudi-pos-online-aetz.onrender.com', 'hudi-soft-com-online-pos.onrender.com', '*.onrender.com']
  }
};

export default config;
