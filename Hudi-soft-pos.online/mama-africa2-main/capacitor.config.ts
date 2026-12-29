import type { CapacitorConfig } from '@capacitor/cli';

const config: CapacitorConfig = {
  appId: 'com.oktech.posonline',
  appName: 'OK TECH POS',
  webDir: 'dist',
  androidScheme: 'https',
  server: {
    allowNavigation: ['ok-teck-pos-backend.onrender.com', 'ok-teck.onrender.com', '*.onrender.com']
  }
};

export default config;
