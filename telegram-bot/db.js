// Telegram Bot — DB Pool (reuse backend DB_* env)
// Shared .env at /var/automate/auto_transfer/.env.
// Pool separate from unified-backend process (own connection pool, same DB).

const mysql = require('mysql2/promise');

// Pool timezone '+00:00' (UTC) — sinkron dgn unified-backend pool
// (index.js:62). Semua query tanggal pakai UTC range string eksplisit.
//
// Fix v4.9.2 B-A2: Force server session_tz '+00:00' via pool 'connection'
// event — mirror pattern dari index.js supaya SELECT TIMESTAMP emit UTC.
// Lihat index.js pool comment untuk detail root cause.
const pool = mysql.createPool({
    host: process.env.DB_HOST || 'localhost',
    user: process.env.DB_USER || 'root',
    password: process.env.DB_PASSWORD || '',
    database: process.env.DB_NAME || 'auto_transfer_db_unified',
    timezone: '+00:00',
    waitForConnections: true,
    connectionLimit: 10,
    queueLimit: 0
});
pool.on('connection', (conn) => {
    conn.query("SET time_zone='+00:00'", (err) => {
        if (err) console.warn('[MySQL telegram-bot] SET session time_zone=UTC failed:', err.message);
    });
});

module.exports = { pool };
