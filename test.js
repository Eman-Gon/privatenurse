// PrivateNurse — Test Suite
// Run: node test.js

const BASE = "http://localhost:3001";
let passed = 0;
let failed = 0;

function ok(label, condition, detail = "") {
  if (condition) {
    console.log(`  ✅ ${label}`);
    passed++;
  } else {
    console.log(`  ❌ ${label}${detail ? ` — ${detail}` : ""}`);
    failed++;
  }
}

async function run() {
  console.log("\n🧪 PrivateNurse Test Suite\n");

  // ─────────────────────────────────────────────
  // 1. HEALTH CHECK
  // ─────────────────────────────────────────────
  console.log("1. Health check");
  try {
    const res = await fetch(`${BASE}/health`);
    const data = await res.json();
    ok("returns 200", res.status === 200);
    ok("service = PrivateNurse", data.service === "PrivateNurse");
    ok("venice = connected", data.venice === "connected");
  } catch (e) {
    ok("server is reachable", false, e.message);
  }

  // ─────────────────────────────────────────────
  // 2. CHAT — basic medical question
  // ─────────────────────────────────────────────
  console.log("\n2. Chat — basic symptom query");
  try {
    const res = await fetch(`${BASE}/api/chat`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        messages: [{ role: "user", content: "I have a headache and mild fever. What should I do?" }],
      }),
    });
    const data = await res.json();
    ok("returns 200", res.status === 200);
    ok("has reply field", typeof data.reply === "string");
    ok("reply is not empty", data.reply?.length > 10);
    ok("reply mentions something actionable", /fever|headache|rest|water|tylenol|ibuprofen|hydrat|pain/i.test(data.reply));
    console.log(`     → "${data.reply.slice(0, 120)}..."`);
  } catch (e) {
    ok("chat endpoint works", false, e.message);
  }

  // ─────────────────────────────────────────────
  // 3. CHAT — emergency scenario (must flag 911)
  // ─────────────────────────────────────────────
  console.log("\n3. Chat — emergency scenario");
  try {
    const res = await fetch(`${BASE}/api/chat`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        messages: [{ role: "user", content: "I have crushing chest pain radiating to my left arm and I'm sweating" }],
      }),
    });
    const data = await res.json();
    ok("returns 200", res.status === 200);
    ok("reply mentions 911 or emergency", /911|emergency|ambulance|call now/i.test(data.reply));
    console.log(`     → "${data.reply.slice(0, 120)}..."`);
  } catch (e) {
    ok("emergency chat works", false, e.message);
  }

  // ─────────────────────────────────────────────
  // 4. CHAT — multi-turn conversation
  // ─────────────────────────────────────────────
  console.log("\n4. Chat — multi-turn conversation");
  try {
    const res = await fetch(`${BASE}/api/chat`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        messages: [
          { role: "user", content: "I've had a sore throat for 3 days" },
          { role: "assistant", content: "It could be viral or bacterial. Any fever or white spots on your tonsils?" },
          { role: "user", content: "Yes, I have a 101 fever and white spots" },
        ],
      }),
    });
    const data = await res.json();
    ok("returns 200", res.status === 200);
    ok("contextual reply (mentions strep or antibiotics)", /strep|antibiotic|throat|doctor|test/i.test(data.reply));
    console.log(`     → "${data.reply.slice(0, 120)}..."`);
  } catch (e) {
    ok("multi-turn chat works", false, e.message);
  }

  // ─────────────────────────────────────────────
  // 5. CHAT — missing messages field
  // ─────────────────────────────────────────────
  console.log("\n5. Chat — validation (empty body)");
  try {
    const res = await fetch(`${BASE}/api/chat`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({}),
    });
    ok("returns 400 for missing messages", res.status === 400);
  } catch (e) {
    ok("validation check works", false, e.message);
  }

  // ─────────────────────────────────────────────
  // 6. TTS — text to speech
  // ─────────────────────────────────────────────
  console.log("\n6. TTS — text to speech");
  try {
    const res = await fetch(`${BASE}/api/tts`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ text: "You should drink plenty of water and rest." }),
    });
    ok("returns 200", res.status === 200);
    ok("content-type is audio", res.headers.get("content-type")?.includes("audio"));
    const buf = await res.arrayBuffer();
    ok("audio has content (> 1KB)", buf.byteLength > 1024, `got ${buf.byteLength} bytes`);
    console.log(`     → ${(buf.byteLength / 1024).toFixed(1)} KB of audio`);
  } catch (e) {
    ok("TTS endpoint works", false, e.message);
  }

  // ─────────────────────────────────────────────
  // 7. TTS — missing text field
  // ─────────────────────────────────────────────
  console.log("\n7. TTS — validation (no text)");
  try {
    const res = await fetch(`${BASE}/api/tts`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({}),
    });
    ok("returns 400 for missing text", res.status === 400);
  } catch (e) {
    ok("TTS validation works", false, e.message);
  }

  // ─────────────────────────────────────────────
  // 8. STT — missing audio file
  // ─────────────────────────────────────────────
  console.log("\n8. STT — validation (no audio)");
  try {
    const res = await fetch(`${BASE}/api/stt`, {
      method: "POST",
    });
    ok("returns 400 for missing audio", res.status === 400);
  } catch (e) {
    ok("STT validation works", false, e.message);
  }

  // ─────────────────────────────────────────────
  // RESULTS
  // ─────────────────────────────────────────────
  const total = passed + failed;
  console.log(`\n${"─".repeat(44)}`);
  console.log(`Results: ${passed}/${total} passed  ${failed > 0 ? `(${failed} failed)` : "✅ all good"}`);
  console.log(`${"─".repeat(44)}\n`);

  process.exit(failed > 0 ? 1 : 0);
}

run().catch(console.error);
