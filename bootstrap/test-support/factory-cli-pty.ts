import { spawn } from "node:child_process";

export async function runCliPty(bin: string, args: string[], env: NodeJS.ProcessEnv, steps: Array<{ expect: string; send: string }>): Promise<{ status: number | null; output: string }> {
	const py = `
import json, os, pty, select, subprocess, sys, time
cmd = json.loads(sys.argv[1])
steps = json.loads(sys.argv[2])
master, slave = pty.openpty()
proc = subprocess.Popen(cmd, stdin=slave, stdout=slave, stderr=slave, close_fds=True)
os.close(slave)
out = bytearray()
pos = 0
deadline = time.time() + 15
for step in steps:
    target = step["expect"].encode()
    while out.find(target, pos) == -1:
        if time.time() > deadline:
            proc.kill()
            sys.stdout.buffer.write(out)
            sys.stderr.write(f"\\nTIMED OUT waiting for {step['expect']!r}\\n")
            sys.exit(98)
        r, _, _ = select.select([master], [], [], 0.1)
        if r:
            try:
                chunk = os.read(master, 4096)
                if not chunk: break
                out.extend(chunk)
            except OSError:
                break
        elif proc.poll() is not None:
            break
    idx = out.find(target, pos)
    if idx == -1:
        break
    pos = idx + len(target)
    os.write(master, step["send"].encode("latin1"))
while time.time() < deadline:
    r, _, _ = select.select([master], [], [], 0.1)
    if r:
        try:
            chunk = os.read(master, 4096)
            if not chunk: break
            out.extend(chunk)
        except OSError:
            break
    if proc.poll() is not None:
        while select.select([master], [], [], 0.05)[0]:
            try:
                chunk = os.read(master, 4096)
                if not chunk: break
                out.extend(chunk)
            except OSError:
                break
        break
os.close(master)
sys.stdout.buffer.write(out)
proc.wait(timeout=5)
sys.exit(proc.returncode if proc.returncode is not None else 99)
`;
	return await new Promise((resolve, reject) => {
		const child = spawn("python3", ["-c", py, JSON.stringify([bin, ...args]), JSON.stringify(steps)], {
			env,
			stdio: ["ignore", "pipe", "pipe"],
		});
		let stdout = "";
		let stderr = "";
		child.stdout.on("data", chunk => { stdout += chunk.toString("utf8"); });
		child.stderr.on("data", chunk => { stderr += chunk.toString("utf8"); });
		child.on("error", reject);
		child.on("close", status => resolve({ status, output: `${stdout}${stderr}`.replaceAll("\r", "") }));
	});
}
