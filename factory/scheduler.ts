import { heldReleasedAttempt, type factoryOperations, type Inspection, type LaunchResult, type ManagerAuthority } from "./operations.ts";
import type { RetirementDiagnostic } from "./storage.ts";

/** The managing Pi adapter: observe first, settle proven work, then dispatch only the observed eligible head. */
export function createFactoryQueueScheduler(options: {
	factory: ReturnType<typeof factoryOperations>;
	factoryId: string;
	authority: ManagerAuthority;
	assertAuthority?: () => void;
	assertAuthorityAndTrust?: (projectCwd?: string) => void;
	onInspection?: (view: Inspection) => void;
	onLaunch?: (result: LaunchResult) => void | Promise<void>;
	onRetirementDiagnostics?: (diagnostics: RetirementDiagnostic[]) => void;
	onAdvanceError?: (error: unknown, info: { recordedAttempt: boolean }) => void;
}) {
	const { factory, factoryId, authority, assertAuthorityAndTrust } = options;
	const inspect = () => {
		const view = factory({ action: "inspect", factory_id: factoryId });
		options.onInspection?.(view);
		return view;
	};
	let inFlight: Promise<void> | undefined;
	return {
		advance(): Promise<void> {
			return inFlight ??= (() => {
				let recordedAttempt = false;
				return Promise.resolve().then(async () => {
					let view = inspect();
					if (view.deleted || view.factory.management !== "managed") return;
					const held = heldReleasedAttempt(view);
					if (held && held.settlement?.execution_settlement.state !== "settled") {
						const adv = await factory({ action: "advance_run", factory_id: factoryId, authority, assertAuthority: options.assertAuthority });
						if (adv.advanced) {
							view = inspect();
							if (view.deleted || view.factory.management !== "managed") return;
						}
					}
					const heldNow = heldReleasedAttempt(view);
					const hasPriorKeptHold = Boolean(view.attempts.some(item =>
						item.release_authorized && (item.state === "cleared" || item.state === "settled") && item.task_id !== heldNow?.task_id && item.kept_checkout_hold === true,
					));
					const hasUnclosedSettled = Boolean(view.attempts.some(item =>
						item.release_authorized && item.state === "settled" && item.task_id !== heldNow?.task_id && item.settlement?.resource_closure.state !== "closed",
					));
					const heldFailed = view.attempts.find(item => !item.historical && item.state === "failed_before_release" && !item.release_authorized);
					if (((heldNow && heldNow.settlement?.execution_settlement.state !== "settled") || (!heldNow && !heldFailed)) && (hasPriorKeptHold || hasUnclosedSettled) && !view.uncertainty.length) {
						const retried = await factory({ action: "settle_run", factory_id: factoryId, authority, assertAuthority: options.assertAuthority });
						options.onRetirementDiagnostics?.(retried.retirement_diagnostics ?? []);
						view = inspect();
						if (view.deleted || view.factory.management !== "managed") return;
					}
					// Only enter the write transaction for failed_before_release when inspect's own check did not already see live nodes or missing markers.
					const failedReadyToProve = Boolean(heldFailed && !heldFailed.retry_eligibility?.reason?.startsWith("Cannot prove non-release yet"));
					if ((heldReleasedAttempt(view)?.settlement?.execution_settlement.state === "settled" || failedReadyToProve) && !view.uncertainty.length) {
						const settled = await factory({ action: "settle_run", factory_id: factoryId, authority, assertAuthority: options.assertAuthority });
						options.onRetirementDiagnostics?.(settled.retirement_diagnostics ?? []);
						if (!settled.settled && !settled.proven_not_released) return; // the evidence changed at the settlement gate
						view = inspect();
						if (view.deleted || view.factory.management !== "managed") return;
					}
					const { eligible, input_id } = view.head_status;
					if (!eligible || !input_id) return;
					const beforeFailedIds = new Set(
						view.attempts
							.filter(item => !item.historical && item.input_id === input_id && (item.state === "failed_before_release" || item.state === "proven_not_released"))
							.map(item => item.attempt_id),
					);
					let result: LaunchResult;
					try {
						result = await factory({ action: "launch", factory_id: factoryId, input_id, authority, assertAuthorityAndTrust });
					} catch (error) {
						try {
							const after = inspect();
							recordedAttempt = after.attempts.some(item =>
								!item.historical
								&& item.input_id === input_id
								&& (item.state === "failed_before_release" || item.state === "proven_not_released")
								&& !beforeFailedIds.has(item.attempt_id),
							);
						} catch { /* keep the original launch error */ }
						throw error;
					}
					await options.onLaunch?.(result);
					inspect();
				}).catch(error => {
					options.onAdvanceError?.(error, { recordedAttempt });
					throw error;
				}).finally(() => { inFlight = undefined; });
			})();
		},
	};
}
