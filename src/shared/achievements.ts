/** Numbers an achievement can be about. Adding one means computing it in `metrics` callers. */
export const metricNames = [
	'totalCulls',
	'totalSupers',
	'foldersFinished',
	'sessionCulls',
	'sessionUndos',
	'sessionUndoRate',
	'sessionPace'
] as const;

export type Metric = (typeof metricNames)[number];
export type Metrics = Record<Metric, number>;

export interface Condition {
	metric: Metric;
	/** Inclusive bounds; give one or both. */
	atLeast?: number;
	atMost?: number;
}

export interface Achievement {
	id: string;
	title: string;
	description: string;
	/** All must hold at once. */
	when: Condition[];
}

const holds = ({ metric, atLeast, atMost }: Condition, metrics: Metrics) =>
	(atLeast === undefined || metrics[metric] >= atLeast) &&
	(atMost === undefined || metrics[metric] <= atMost);

/** Achievements that hold now and weren't unlocked before, in definition order. */
export function newlyUnlocked(
	achievements: Achievement[],
	metrics: Metrics,
	unlocked: Record<string, unknown>
): Achievement[] {
	return achievements.filter(
		(achievement) =>
			!(achievement.id in unlocked) &&
			achievement.when.every((condition) => holds(condition, metrics))
	);
}
