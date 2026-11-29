console.log("Loading webhook...");
import("./webhook.js").catch(err => {
  console.error("STARTUP ERROR:", err.message);
  console.error(err.stack);
  process.exit(1);
});
