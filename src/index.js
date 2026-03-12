/**
 * PhysioFirst API — Cloudflare Worker + D1 + Resend
 *
 * Endpoints:
 *   GET  /api/slots?from=YYYY-MM-DD&to=YYYY-MM-DD  → available slots
 *   POST /api/book                                   → book appointment
 *   GET  /api/appointments?email=xxx                 → patient's appointments
 *   POST /api/cancel                                 → cancel appointment
 */

export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    const path = url.pathname;

    // CORS
    if (request.method === "OPTIONS") {
      return corsResponse(env, request);
    }

    try {
      let response;

      if (path === "/api/slots" && request.method === "GET") {
        response = await handleGetSlots(url, env);
      } else if (path === "/api/book" && request.method === "POST") {
        response = await handleBookAppointment(request, env);
      } else if (path === "/api/appointments" && request.method === "GET") {
        response = await handleGetAppointments(url, env);
      } else if (path === "/api/cancel" && request.method === "POST") {
        response = await handleCancelAppointment(request, env);
      } else if (path === "/") {
        response = json({ status: "ok", service: "PhysioFirst API" });
      } else {
        response = json({ error: "Not found" }, 404);
      }

      return addCors(response, env, request);
    } catch (err) {
      return addCors(json({ error: err.message }, 500), env, request);
    }
  },
};

// ===========================
// GET /api/slots
// ===========================

async function handleGetSlots(url, env) {
  const from = url.searchParams.get("from") || todayStr();
  const to = url.searchParams.get("to") || addDays(todayStr(), 6);

  // Get all booked slots in range
  const booked = await env.DB.prepare(
    `SELECT appointment_date, appointment_time FROM appointments 
     WHERE appointment_date >= ? AND appointment_date <= ? AND status = 'confirmed'`
  ).bind(from, to).all();

  const bookedSet = new Set(
    booked.results.map((r) => `${r.appointment_date}_${r.appointment_time}`)
  );

  // Generate available slots
  const startHour = parseInt(env.SLOT_START_HOUR || "9");
  const endHour = parseInt(env.SLOT_END_HOUR || "18");
  const lunchStart = parseInt(env.LUNCH_START || "13");
  const lunchEnd = parseInt(env.LUNCH_END || "14");

  const slots = {};
  let current = from;

  while (current <= to) {
    const dayOfWeek = new Date(current + "T00:00:00").getDay();

    // Skip Sundays (0)
    if (dayOfWeek !== 0) {
      const daySlots = [];

      for (let h = startHour; h < endHour; h++) {
        // Skip lunch
        if (h >= lunchStart && h < lunchEnd) continue;

        const timeStr = `${h.toString().padStart(2, "0")}:00`;
        const key = `${current}_${timeStr}`;

        // Skip past times for today
        if (current === todayStr()) {
          const now = new Date();
          // Use IST (UTC+5:30) for India
          const istHour = now.getUTCHours() + 5 + (now.getUTCMinutes() >= 30 ? 1 : 0);
          if (h <= istHour) continue;
        }

        daySlots.push({
          time: timeStr,
          display: formatTimeDisplay(h),
          available: !bookedSet.has(key),
        });
      }

      if (daySlots.length > 0) {
        slots[current] = {
          date: current,
          day: formatDayName(current),
          display: formatDateDisplay(current),
          slots: daySlots,
        };
      }
    }

    current = addDays(current, 1);
  }

  return json({ slots });
}

// ===========================
// POST /api/book
// ===========================

async function handleBookAppointment(request, env) {
  const body = await request.json();
  const { name, email, phone, problem, date, time } = body;

  // Validate
  if (!name || !email || !phone || !problem || !date || !time) {
    return json({ error: "All fields are required" }, 400);
  }

  if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) {
    return json({ error: "Invalid date format" }, 400);
  }

  if (!/^\d{2}:00$/.test(time)) {
    return json({ error: "Invalid time format" }, 400);
  }

  // Check if slot is still available
  const existing = await env.DB.prepare(
    `SELECT id FROM appointments 
     WHERE appointment_date = ? AND appointment_time = ? AND status = 'confirmed'`
  ).bind(date, time).first();

  if (existing) {
    return json({ error: "This slot is no longer available. Please choose another." }, 409);
  }

  // Book it
  const result = await env.DB.prepare(
    `INSERT INTO appointments (patient_name, patient_email, patient_phone, problem, appointment_date, appointment_time)
     VALUES (?, ?, ?, ?, ?, ?)`
  ).bind(name, email, phone, problem, date, time).run();

  // Send emails via Resend
  const hour = parseInt(time.split(":")[0]);
  const displayTime = formatTimeDisplay(hour);
  const displayDate = formatDateDisplay(date);

  try {
    await sendDoctorEmail(env, { name, email, phone, problem, date: displayDate, time: displayTime });
    await sendPatientEmail(env, { name, email, problem, date: displayDate, time: displayTime });
  } catch (emailErr) {
    console.error("Email failed:", emailErr);
    // Don't fail the booking if email fails
  }

  return json({
    success: true,
    message: "Appointment booked successfully!",
    appointment: {
      id: result.meta.last_row_id,
      date: displayDate,
      time: displayTime,
      patient: name,
    },
  });
}

// ===========================
// GET /api/appointments
// ===========================

async function handleGetAppointments(url, env) {
  const email = url.searchParams.get("email");
  if (!email) return json({ error: "Email required" }, 400);

  const result = await env.DB.prepare(
    `SELECT * FROM appointments WHERE patient_email = ? ORDER BY appointment_date DESC, appointment_time DESC`
  ).bind(email).all();

  return json({ appointments: result.results });
}

// ===========================
// POST /api/cancel
// ===========================

async function handleCancelAppointment(request, env) {
  const { id, email } = await request.json();
  if (!id || !email) return json({ error: "ID and email required" }, 400);

  const appointment = await env.DB.prepare(
    `SELECT * FROM appointments WHERE id = ? AND patient_email = ? AND status = 'confirmed'`
  ).bind(id, email).first();

  if (!appointment) {
    return json({ error: "Appointment not found or already cancelled" }, 404);
  }

  await env.DB.prepare(
    `UPDATE appointments SET status = 'cancelled', updated_at = datetime('now') WHERE id = ?`
  ).bind(id).run();

  return json({ success: true, message: "Appointment cancelled" });
}

// ===========================
// EMAIL via RESEND
// ===========================

async function sendDoctorEmail(env, data) {
  if (!env.RESEND_API_KEY) return;

  const fromAddress = env.RESEND_FROM_EMAIL || "onboarding@resend.dev";

  await fetch("https://api.resend.com/emails", {
    method: "POST",
    headers: {
      Authorization: `Bearer ${env.RESEND_API_KEY}`,
      "Content-Type": "application/json",
    },
    body: JSON.stringify({
      from: `${env.CLINIC_NAME} <${fromAddress}>`,
      to: [env.DOCTOR_EMAIL],
      subject: `New Appointment: ${data.name} — ${data.date} at ${data.time}`,
      html: `
        <div style="font-family: sans-serif; max-width: 600px; margin: 0 auto;">
          <h2 style="color: #0f766e;">New Appointment Booked</h2>
          <table style="width: 100%; border-collapse: collapse;">
            <tr><td style="padding: 8px 0; color: #666;">Patient</td><td style="padding: 8px 0; font-weight: 600;">${data.name}</td></tr>
            <tr><td style="padding: 8px 0; color: #666;">Email</td><td style="padding: 8px 0;">${data.email}</td></tr>
            <tr><td style="padding: 8px 0; color: #666;">Phone</td><td style="padding: 8px 0;">${data.phone}</td></tr>
            <tr><td style="padding: 8px 0; color: #666;">Date</td><td style="padding: 8px 0; font-weight: 600;">${data.date}</td></tr>
            <tr><td style="padding: 8px 0; color: #666;">Time</td><td style="padding: 8px 0; font-weight: 600;">${data.time}</td></tr>
            <tr><td style="padding: 8px 0; color: #666;">Problem</td><td style="padding: 8px 0;">${data.problem}</td></tr>
          </table>
        </div>
      `,
    }),
  });
}

async function sendPatientEmail(env, data) {
  if (!env.RESEND_API_KEY) return;

  const fromAddress = env.RESEND_FROM_EMAIL || "onboarding@resend.dev";

  await fetch("https://api.resend.com/emails", {
    method: "POST",
    headers: {
      Authorization: `Bearer ${env.RESEND_API_KEY}`,
      "Content-Type": "application/json",
    },
    body: JSON.stringify({
      from: `${env.CLINIC_NAME} <${fromAddress}>`,
      to: [data.email],
      subject: `Appointment Confirmed — ${data.date} at ${data.time}`,
      html: `
        <div style="font-family: sans-serif; max-width: 600px; margin: 0 auto;">
          <h2 style="color: #0f766e;">Appointment Confirmed ✓</h2>
          <p>Hi ${data.name},</p>
          <p>Your appointment at <strong>${env.CLINIC_NAME}</strong> has been confirmed.</p>
          <div style="background: #f0fdfa; border: 1px solid #99f6e4; border-radius: 12px; padding: 20px; margin: 20px 0;">
            <p style="margin: 4px 0;"><strong>Date:</strong> ${data.date}</p>
            <p style="margin: 4px 0;"><strong>Time:</strong> ${data.time}</p>
            <p style="margin: 4px 0;"><strong>Issue:</strong> ${data.problem}</p>
          </div>
          <p style="color: #666; font-size: 14px;">Please arrive 10 minutes early. If you need to cancel or reschedule, reply to this email.</p>
          <p>— ${env.DOCTOR_NAME}, ${env.CLINIC_NAME}</p>
        </div>
      `,
    }),
  });
}

// ===========================
// HELPERS
// ===========================

function todayStr() {
  // IST
  const now = new Date();
  const ist = new Date(now.getTime() + 5.5 * 60 * 60 * 1000);
  return ist.toISOString().split("T")[0];
}

function addDays(dateStr, days) {
  const d = new Date(dateStr + "T00:00:00");
  d.setDate(d.getDate() + days);
  return d.toISOString().split("T")[0];
}

function formatTimeDisplay(hour) {
  if (hour === 0) return "12:00 AM";
  if (hour === 12) return "12:00 PM";
  if (hour < 12) return `${hour}:00 AM`;
  return `${hour - 12}:00 PM`;
}

function formatDayName(dateStr) {
  const days = ["Sunday", "Monday", "Tuesday", "Wednesday", "Thursday", "Friday", "Saturday"];
  return days[new Date(dateStr + "T00:00:00").getDay()];
}

function formatDateDisplay(dateStr) {
  const d = new Date(dateStr + "T00:00:00");
  const months = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
  return `${d.getDate()} ${months[d.getMonth()]} ${d.getFullYear()}`;
}

function json(data, status = 200) {
  return new Response(JSON.stringify(data), {
    status,
    headers: { "Content-Type": "application/json" },
  });
}

function corsResponse(env, request) {
  return new Response(null, {
    status: 204,
    headers: corsHeaders(env, request),
  });
}

function addCors(response, env, request) {
  const headers = new Headers(response.headers);
  Object.entries(corsHeaders(env, request)).forEach(([k, v]) => headers.set(k, v));
  return new Response(response.body, { status: response.status, headers });
}

function corsHeaders(env, request) {
  const origin = request?.headers?.get("Origin") || "";
  const allowed = (env.FRONTEND_URL || "").split(",").map((u) => u.trim());
  // Always allow localhost for dev
  allowed.push("http://localhost:5173", "http://localhost:3000");

  const allowOrigin = allowed.includes(origin) ? origin : allowed[0] || "*";

  return {
    "Access-Control-Allow-Origin": allowOrigin,
    "Access-Control-Allow-Methods": "GET, POST, OPTIONS",
    "Access-Control-Allow-Headers": "Content-Type",
    "Access-Control-Max-Age": "86400",
  };
}
