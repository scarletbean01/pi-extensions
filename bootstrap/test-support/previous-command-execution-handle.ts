// Version 1 command handle as written before launch_mode, scope and descendant_marker.
export function previousCommandExecutionHandle(runId: string, entry: {
	instance_id: string;
	node_id: string;
	persona_name: string;
	attempt_id?: string;
}) {
	return {
		version: 1,
		identity: {
			run_id: runId,
			instance_id: entry.instance_id,
			node_id: entry.node_id,
			persona_name: entry.persona_name,
			attempt_id: entry.attempt_id ?? entry.instance_id,
		},
		pgid: 2147483645,
		started_at: "2026-11-17T10:00:00.000Z",
	};
}
