// 전체 대조 — 매일 07시(KST) = 22:00 UTC. 스케줄은 netlify.toml.
const { runSync } = require("./lib/pnb-timeline-core");

exports.handler = async () => {
  try {
    const r = await runSync("full");
    return { statusCode: 200, body: JSON.stringify(r) };
  } catch (err) {
    console.error("pnb-timeline 전체 대조 실패", err);
    return { statusCode: 500, body: String(err.message || err) };
  }
};
