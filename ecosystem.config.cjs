// PM2 ecosystem — Solana Copytrade Trenches (heartless)
//
// Morning Report PnL berjalan otomatis di dalam proses bot (default: 08:10 WIB / UTC+7).
// Atur waktu laporan di .env atau user-config.json: MORNING_BRIEFING_TIME=08:10
//
//   pm2 start ecosystem.config.cjs
//   pm2 save

module.exports = {
  apps: [
    {
      // Listener onLogs & scheduler laporan pagi internal
      name: "heartless",
      script: "src/index.js",
      cwd: __dirname,
      autorestart: true,
      max_restarts: 20,
      restart_delay: 5000,
      exp_backoff_restart_delay: 200,
      time: true,
      out_file: "./logs/tracker-out.log",
      error_file: "./logs/tracker-error.log",
      merge_logs: true,
      env: {
        NODE_ENV: "production",
        NODE_OPTIONS: "--dns-result-order=ipv4first",
      },
    },
  ],
};
