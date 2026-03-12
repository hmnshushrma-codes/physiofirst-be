-- PhysioFirst D1 Schema
-- Run: wrangler d1 execute physiofirst-db --file=./schema.sql

CREATE TABLE IF NOT EXISTS appointments (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  patient_name TEXT NOT NULL,
  patient_email TEXT NOT NULL,
  patient_phone TEXT NOT NULL,
  problem TEXT NOT NULL,
  appointment_date TEXT NOT NULL,  -- YYYY-MM-DD
  appointment_time TEXT NOT NULL,  -- HH:00 (e.g., "09:00", "14:00")
  status TEXT DEFAULT 'confirmed', -- confirmed, cancelled, completed
  created_at TEXT DEFAULT (datetime('now')),
  updated_at TEXT DEFAULT (datetime('now'))
);

-- Index for quick slot availability lookup
CREATE INDEX IF NOT EXISTS idx_appointments_date_time 
ON appointments(appointment_date, appointment_time, status);

-- Index for patient lookup
CREATE INDEX IF NOT EXISTS idx_appointments_email 
ON appointments(patient_email);
