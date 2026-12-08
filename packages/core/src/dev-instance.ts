import { kill, pid, stdin } from "node:process";

stdin.on("end", () => kill(pid, "SIGTERM"));
stdin.resume();

const { runInstance } = await import("./main.ts");
await runInstance("refresh_on_start");
