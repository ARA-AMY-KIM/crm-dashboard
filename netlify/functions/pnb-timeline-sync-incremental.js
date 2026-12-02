// 증분 동기화 — 평일 08~20시(KST) 30분마다. 스케줄은 netlify.toml.
// cron은 UTC라 범위를 넓게 잡고 여기서 KST 평일·시간을 거른다.
const { runSync } = require("./lib/pnb-timeline-core");

exports.handler = async () => {
  const kst = new Date(Date.now() + 9 * 3600000);
  const dow = kst.getUTCDay(); // 0=일
  const hour = kst.getUTCHours();
  const min = kst.getUTCMinutes();
  const inWindow = dow >= 1 && dow <= 5 && hour >= 8 && (hour < 20 || (hour === 20 && min < 5));
  if (!inWindow) return { statusCode: 200, body: "skip: KST 평일 08~20시 밖" };
  try {
    const r = await runSync("incremental");
    return { statusCode: 200, body: JSON.stringify(r) };
  } catch (err) {
    console.error("pnb-timeline 증분 동기화 실패", err);
    return { statusCode: 500, body: String(err.message || err) };
  }
};
