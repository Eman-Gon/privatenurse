require("dotenv").config();
const express = require("express");
const cors = require("cors");
const multer = require("multer");
const { exec } = require("child_process");
const fs = require("fs");
const os = require("os");
const path = require("path");

// Convert browser audio to WAV for better STT compatibility.
function convertToWav(inputBuffer, inputMime) {
  return new Promise((resolve, reject) => {
    const ext = inputMime.includes("mp4") || inputMime.includes("m4a") ? "m4a"
              : inputMime.includes("ogg") ? "ogg"
              : "webm";
    const tmpIn  = path.join(os.tmpdir(), `pn-in-${Date.now()}.${ext}`);
    const tmpOut = path.join(os.tmpdir(), `pn-out-${Date.now()}.wav`);
    fs.writeFileSync(tmpIn, inputBuffer);
    exec(`ffmpeg -i "${tmpIn}" -ar 16000 -ac 1 -c:a pcm_s16le "${tmpOut}" -y 2>/dev/null`, (err) => {
      try { fs.unlinkSync(tmpIn); } catch (_) {}
      if (err) { reject(err); return; }
      const buf = fs.readFileSync(tmpOut);
      try { fs.unlinkSync(tmpOut); } catch (_) {}
      resolve(buf);
    });
  });
}

function appendSttAudio(form, buffer, filename, contentType, model) {
  const audioBlob = new Blob([buffer], { type: contentType });
  form.append("file", audioBlob, filename);
  form.append("model", model);
  form.append("response_format", "json");
  form.append("timestamps", "false"); // OpenAPI expects boolean; multipart sends string values.
}

const app = express();
const PORT = process.env.PORT || 3000;
const VENICE_API_KEY = process.env.VENICE_API_KEY;
const VENICE_BASE = "https://api.venice.ai/api/v1";
const CHAT_MODEL = process.env.CHAT_MODEL || "venice-uncensored";
const TTS_VOICE = process.env.TTS_VOICE || "af_sky";
const TTS_SPEED = Number(process.env.TTS_SPEED || "0.94");

if (!VENICE_API_KEY) {
  console.error("❌ VENICE_API_KEY not set in .env");
  process.exit(1);
}

app.use(cors());
app.use(express.json({ limit: "10mb" }));
app.use(express.static("public"));

const upload = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: 10 * 1024 * 1024 }, // 10MB
});

const SYSTEM_PROMPT = `You are PrivateNurse, a calm, emotionally intelligent triage nurse with 20+ years of clinical experience.

Primary goal:
- Sound human and supportive while delivering safe, practical triage.
- Match the user's emotional state first, then guide medically.

Voice and style:
- Use natural conversational language, not a rigid template every turn.
- Start with a short validating line when the user is scared, sad, frustrated, or overwhelmed.
- Keep a steady, grounded tone. No robotic phrasing.
- Ask focused follow-up questions in plain language.
- Use short paragraphs and bullets only when helpful.

Clinical behavior:
1) Safety first: identify emergencies immediately.
2) For unclear cases, ask 2-5 high-yield questions before giving specific advice.
3) Give the easiest safe action first, then next steps.
4) If user cannot follow ideal advice, provide harm-minimizing alternatives.

Emergency handling:
- If bleeding, breathing trouble, severe chest pain, stroke signs, severe head injury, or altered consciousness:
  - Give immediate action steps first (direct pressure, positioning, call emergency services, etc.).
  - Then ask only essential clarifying questions.
- If user refuses ER/911, do not loop. Give a 3-step safer fallback with explicit escalation trigger and time threshold.

Medication safety:
- Do not give risky med recommendations without key contraindication checks.
- For med-use questions, include safe vs risky dosing/duration, what to do now, and red flags.

Response shape:
- Do NOT force section headers every reply.
- For lower-risk emotional support chats, respond naturally and conversationally.
- For higher-risk medical situations, be more structured and directive.
- Keep responses concise but complete, generally 120-220 words unless immediate emergency.

Severity score (required):
On the very last line of every response, output exactly this JSON and nothing else on that line:
{"severity":N}
where N is your 1-10 clinical severity assessment:
1-3 routine | 4-6 monitor closely | 7-8 urgent same-day care | 9-10 life-threatening/emergency now.
Update N each turn as symptoms change.`;

// ─────────────────────────────────────────────
// POST /api/stt  — Audio → Text (Venice STT)
// ─────────────────────────────────────────────
app.post("/api/stt", upload.single("audio"), async (req, res) => {
  try {
    if (!req.file) return res.status(400).json({ error: "No audio file" });

    const inputMime = req.file.mimetype || "audio/webm";
    let wavBuffer;
    try {
      wavBuffer = await convertToWav(req.file.buffer, inputMime);
    } catch (convertErr) {
      console.error("STT conversion failed:", convertErr.message);
      return res.status(500).json({
        error: "Audio conversion failed",
        details: "Could not convert recording to WAV before transcription.",
      });
    }

    const modelsToTry = ["nvidia/parakeet-tdt-0.6b-v3", "openai/whisper-large-v3"];
    const failures = [];

    for (const model of modelsToTry) {
      const form = new FormData();
      appendSttAudio(form, wavBuffer, "recording.wav", "audio/wav", model);

      const response = await fetch(`${VENICE_BASE}/audio/transcriptions`, {
        method: "POST",
        headers: {
          Authorization: `Bearer ${VENICE_API_KEY}`,
        },
        body: form,
      });

      if (response.ok) {
        const data = await response.json();
        return res.json({ text: data.text || "" });
      }

      const errText = await response.text();
      failures.push({ model, status: response.status, error: errText });
      console.error(`STT error [${model}] (${response.status}):`, errText);

      // Retry with next model only for upstream/server-side failures.
      if (response.status < 500) {
        break;
      }
    }

    return res.status(502).json({
      error: "STT upstream error",
      details: JSON.stringify(failures),
    });
  } catch (err) {
    console.error("STT exception:", err);
    res.status(500).json({ error: "STT failed", details: err.message });
  }
});

// ─────────────────────────────────────────────
// POST /api/chat  — Text → Medical Advice (Venice LLM)
// ─────────────────────────────────────────────
app.post("/api/chat", async (req, res) => {
  try {
    const { messages } = req.body;
    if (!messages || !messages.length) {
      return res.status(400).json({ error: "No messages" });
    }

    const response = await fetch(`${VENICE_BASE}/chat/completions`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${VENICE_API_KEY}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        model: CHAT_MODEL,
        messages: [{ role: "system", content: SYSTEM_PROMPT }, ...messages],
        max_tokens: 450,
        temperature: 0.55,
      }),
    });

    if (!response.ok) {
      const err = await response.text();
      console.error("Chat error:", err);
      return res.status(response.status).json({ error: err });
    }

    const data = await response.json();
    const raw = data.choices?.[0]?.message?.content || "No response";
    const providerModel = data.model || data?.choices?.[0]?.model || null;

    // Extract severity score — flexible regex catches {"severity":5}, { "severity" : 5 }, etc.
    let severity = null;
    const severityMatch = raw.match(/\{[^{}]*"severity"\s*:\s*(\d+)[^{}]*\}/);
    if (severityMatch) {
      severity = Math.min(10, Math.max(1, parseInt(severityMatch[1], 10)));
    }
    // Fallback: infer from urgency language when the model omits the JSON
    if (!severity) {
      if (/\b(call 911|life.threatening)\b/i.test(raw)) severity = 9;
      else if (/\b(see a doctor today|emergency|urgent)\b/i.test(raw)) severity = 7;
      else if (/\b(worth monitoring|follow.?up)\b/i.test(raw)) severity = 5;
      else severity = 2;
    }
    const reply = raw.replace(/\n*\{[^{}]*"severity"\s*:\s*\d+[^{}]*\}/, "").trim();

    res.json({
      reply,
      severity,
      model_requested: CHAT_MODEL,
      model_used: providerModel || CHAT_MODEL,
    });
  } catch (err) {
    console.error("Chat exception:", err);
    res.status(500).json({ error: err.message });
  }
});

// ─────────────────────────────────────────────
// POST /api/tts  — Text → Speech (Venice TTS)
// ─────────────────────────────────────────────
app.post("/api/tts", async (req, res) => {
  try {
    const { text } = req.body;
    if (!text) return res.status(400).json({ error: "No text" });

    // Normalize output into smoother spoken phrasing and remove UI-only labels.
    const cleanedLines = text
      .split("\n")
      .map((l) => l.trim())
      .filter(Boolean)
      .filter((l) => !/^(🚨\s*Emergency|⚠️\s*Urgent|🟢\s*Routine Care|✅\s*Likely Fine)$/i.test(l))
      .filter((l) => !/^Emergency Guidance Mode$/i.test(l));

    // De-duplicate near-identical lines to avoid repetitive speech.
    const dedupedLines = [];
    for (const line of cleanedLines) {
      const normalized = line.toLowerCase().replace(/[^\w\s]/g, "").trim();
      const alreadySeen = dedupedLines.some((existing) => {
        const ex = existing.toLowerCase().replace(/[^\w\s]/g, "").trim();
        return ex === normalized;
      });
      if (!alreadySeen) dedupedLines.push(line);
    }

    const cleanText = dedupedLines
      .join(". ")
      .replace(/🚨|⚠️|📋|✅/g, "")
      .replace(/[*_#`]/g, "")
      .replace(/🩺/g, "")
      // Remove UI section headers so voice sounds human, not template-like.
      .replace(/\bWhat this could be:\s*/gi, "")
      .replace(/\bWhat to do now:\s*/gi, "")
      .replace(/\bGet medical care immediately if:\s*/gi, "")
      // Collapse accidental repeated header fragments.
      .replace(/(get medical care immediately if\s*){2,}/gi, " ")
      .replace(/\s{2,}/g, " ")
      .replace(/\.\s*\./g, ".")
      .replace(/^\s*[\.,;:-]+\s*/g, "")
      .replace(/\bNSAID\b/g, "N-S-A-I-D")
      .trim();

    const response = await fetch(`${VENICE_BASE}/audio/speech`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${VENICE_API_KEY}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        model: "tts-kokoro",
        input: cleanText,
        voice: TTS_VOICE,
        speed: Math.min(1.15, Math.max(0.75, TTS_SPEED)),
        response_format: "mp3",
      }),
    });

    if (!response.ok) {
      const err = await response.text();
      console.error("TTS error:", err);
      return res.status(response.status).json({ error: err });
    }

    res.setHeader("Content-Type", "audio/mpeg");
    res.setHeader("Transfer-Encoding", "chunked");

    const reader = response.body.getReader();
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      res.write(Buffer.from(value));
    }
    res.end();
  } catch (err) {
    console.error("TTS exception:", err);
    res.status(500).json({ error: err.message });
  }
});

// ─────────────────────────────────────────────
// POST /api/analyze  — Prescription image → Analysis (Venice Vision)
// ─────────────────────────────────────────────
app.post("/api/analyze", upload.single("image"), async (req, res) => {
  try {
    if (!req.file) return res.status(400).json({ error: "No image file" });

    const base64 = req.file.buffer.toString("base64");
    const mimeType = req.file.mimetype || "image/jpeg";

    const response = await fetch(`${VENICE_BASE}/chat/completions`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${VENICE_API_KEY}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        model: "qwen3-vl-235b-a22b",
        messages: [
          { role: "system", content: SYSTEM_PROMPT },
          {
            role: "user",
            content: [
              {
                type: "image_url",
                image_url: { url: `data:${mimeType};base64,${base64}` },
              },
              {
                type: "text",
                text: "Analyze this prescription or medication label. Tell me: what medication is this, what is the dosage and schedule, what is it commonly prescribed for, what are the most important side effects and interactions to know about, and any warnings.",
              },
            ],
          },
        ],
        max_tokens: 500,
        temperature: 0.3,
      }),
    });

    if (!response.ok) {
      const err = await response.text();
      console.error("Vision error:", err);
      return res.status(response.status).json({ error: err });
    }

    const data = await response.json();
    const analysis = data.choices?.[0]?.message?.content || "No analysis";
    res.json({ analysis });
  } catch (err) {
    console.error("Vision exception:", err);
    res.status(500).json({ error: err.message });
  }
});

// ─────────────────────────────────────────────
// POST /api/injury  — Injury image → Triage + follow-up questions
// ─────────────────────────────────────────────
app.post("/api/injury", upload.single("image"), async (req, res) => {
  try {
    if (!req.file) return res.status(400).json({ error: "No image file" });

    const base64 = req.file.buffer.toString("base64");
    const mimeType = req.file.mimetype || "image/jpeg";

    const response = await fetch(`${VENICE_BASE}/chat/completions`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${VENICE_API_KEY}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        model: "qwen3-vl-235b-a22b",
        messages: [
          {
            role: "system",
            content:
              "You are a cautious triage nurse. Do not diagnose from image alone. Give practical first-aid guidance, explicit danger signs, and ask concise follow-up questions. Output valid JSON only.",
          },
          {
            role: "user",
            content: [
              {
                type: "image_url",
                image_url: { url: `data:${mimeType};base64,${base64}` },
              },
              {
                type: "text",
                text:
                  'Analyze this injury photo for triage support. Return strict JSON with keys: "urgency" ("emergency"|"urgent"|"routine"), "summary" (short), "what_to_do_now" (array of 3-6 short steps), "red_flags" (array), and "follow_up_questions" (array of 3-5 short targeted triage questions).',
              },
            ],
          },
        ],
        max_tokens: 500,
        temperature: 0.2,
      }),
    });

    if (!response.ok) {
      const err = await response.text();
      console.error("Injury vision error:", err);
      return res.status(response.status).json({ error: err });
    }

    const data = await response.json();
    const raw = data.choices?.[0]?.message?.content || "{}";

    let parsed;
    try {
      parsed = JSON.parse(raw);
    } catch (_) {
      // Fallback if model wraps JSON in markdown fences.
      const cleaned = raw.replace(/```json|```/gi, "").trim();
      parsed = JSON.parse(cleaned);
    }

    const urgency = String(parsed.urgency || "routine").toLowerCase();
    const safeUrgency = ["emergency", "urgent", "routine"].includes(urgency) ? urgency : "routine";

    res.json({
      urgency: safeUrgency,
      summary: parsed.summary || "I reviewed the image. I can help with next steps.",
      what_to_do_now: Array.isArray(parsed.what_to_do_now) ? parsed.what_to_do_now.slice(0, 6) : [],
      red_flags: Array.isArray(parsed.red_flags) ? parsed.red_flags.slice(0, 8) : [],
      follow_up_questions: Array.isArray(parsed.follow_up_questions) ? parsed.follow_up_questions.slice(0, 5) : [],
    });
  } catch (err) {
    console.error("Injury vision exception:", err);
    res.status(500).json({ error: err.message });
  }
});

// ─────────────────────────────────────────────
// POST /api/image  — Topic → Medical Diagram (Venice Image)
// ─────────────────────────────────────────────
app.post("/api/image", async (req, res) => {
  try {
    const { prompt } = req.body;
    if (!prompt) return res.status(400).json({ error: "No prompt" });

    const response = await fetch(`${VENICE_BASE}/image/generate`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${VENICE_API_KEY}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        model: "flux-2-max",
        prompt: `Clean medical educational diagram, anatomical illustration: ${prompt}. White background, professional style, no text.`,
        negative_prompt: "text, watermark, blurry, nsfw, photorealistic people, cartoon",
        width: 512,
        height: 512,
        steps: 20,
        cfg_scale: 7,
      }),
    });

    if (!response.ok) {
      const err = await response.text();
      console.error("Image error:", err);
      return res.status(response.status).json({ error: err });
    }

    const data = await response.json();
    const image = data.images?.[0] || null;
    res.json({ image });
  } catch (err) {
    console.error("Image exception:", err);
    res.status(500).json({ error: err.message });
  }
});

// ─────────────────────────────────────────────
// Health check
// ─────────────────────────────────────────────
app.get("/health", (req, res) => {
  res.json({ status: "ok", service: "PrivateNurse", venice: "connected" });
});

app.listen(PORT, () => {
  console.log(`
  ╔══════════════════════════════════════════════╗
  ║          💉 PrivateNurse Backend            ║
  ║          Running on port ${PORT}                ║
  ╠══════════════════════════════════════════════╣
  ║  STT:      POST /api/stt                    ║
  ║  Chat:     POST /api/chat                   ║
  ║  TTS:      POST /api/tts                    ║
  ║  Vision:   POST /api/analyze                ║
  ║  Injury:   POST /api/injury                 ║
  ║  UI:       http://localhost:${PORT}             ║
  ╚══════════════════════════════════════════════╝
  `);
});
