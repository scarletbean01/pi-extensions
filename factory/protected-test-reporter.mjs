function serializeError(err) {
	if (!err || typeof err !== "object") {
		return typeof err === "string" ? { message: err } : undefined;
	}
	const cause = err.cause && typeof err.cause === "object"
		? {
			...(typeof err.cause.name === "string" ? { name: err.cause.name } : {}),
			...(typeof err.cause.message === "string" ? { message: err.cause.message } : {}),
			...(typeof err.cause.code === "string" ? { code: err.cause.code } : {}),
		}
		: typeof err.cause === "string"
			? { message: err.cause }
			: undefined;
	return {
		...(typeof err.name === "string" ? { name: err.name } : {}),
		...(typeof err.message === "string" ? { message: err.message } : {}),
		...(typeof err.code === "string" ? { code: err.code } : {}),
		...(typeof err.failureType === "string" ? { failureType: err.failureType } : {}),
		...(cause ? { cause } : {}),
	};
}

export default async function* protectedTestReporter(source) {
	for await (const event of source) {
		if (event.type !== "test:pass" && event.type !== "test:fail" && event.type !== "test:summary") {
			continue;
		}
		const data = event.data ?? {};
		const payload = {
			type: event.type,
			data: {
				...(typeof data.name === "string" ? { name: data.name } : {}),
				...(typeof data.file === "string" ? { file: data.file } : {}),
				...(typeof data.entryFile === "string" ? { entryFile: data.entryFile } : {}),
				...(data.skip !== undefined ? { skip: data.skip } : {}),
				...(data.todo !== undefined ? { todo: data.todo } : {}),
				...(data.details ? {
					details: {
						...(typeof data.details.type === "string" ? { type: data.details.type } : {}),
						...(data.details.error ? { error: serializeError(data.details.error) } : {}),
					},
				} : {}),
				...(typeof data.success === "boolean" ? { success: data.success } : {}),
				...(data.counts ? { counts: data.counts } : {}),
			},
		};
		yield `${JSON.stringify(payload)}\n`;
	}
}
