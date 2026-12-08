// A stand-alone webhook receiver, run as a SEPARATE node process by the
// done-when test: it knows nothing of ServeOS except the signing secret and
// the documented verification sample. Prints its port, then one JSON line per
// delivery: { type, verified, body }.
import { createServer } from "node:http";
import { verifyServeOSWebhook } from "../../../../docs/api/examples/verify-webhook.mjs";

const secret = process.env.SERVEOS_WEBHOOK_SECRET;
const server = createServer((req, res) => {
  let raw = "";
  req.setEncoding("utf8");
  req.on("data", (c) => { raw += c; });
  req.on("end", () => {
    const verified = verifyServeOSWebhook(secret, raw, req.headers);
    process.stdout.write(JSON.stringify({ type: req.headers["serveos-event-type"], verified, body: JSON.parse(raw) }) + "\n");
    res.writeHead(verified ? 200 : 400).end();
  });
});
server.listen(0, "127.0.0.1", () => process.stdout.write(JSON.stringify({ port: server.address().port }) + "\n"));
