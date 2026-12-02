import { kill, pid, stdin } from "node:process";

stdin.on("end", () => kill(pid, "SIGTERM"));
stdin.resume();

// A static import would run main.ts, including its top-level await, before the listener above exists.
await import("./main.ts");
