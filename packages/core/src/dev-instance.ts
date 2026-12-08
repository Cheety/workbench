import { kill, pid, stdin } from "node:process";

stdin.on("end", () => kill(pid, "SIGTERM"));
stdin.resume();

// A static import would load main.ts, and with it the instance, before the listener above exists.
const { runInstance } = await import("./main.ts");
await runInstance("refresh_on_start");
