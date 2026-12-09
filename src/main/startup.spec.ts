import { describe, expect, it } from 'vitest';
import { startup, type StartupSteps } from './startup.ts';

describe('startup', () => {
	it('should only quit in a copy without the single-instance lock, never recovering moves', async () => {
		// Arrange
		const { steps, ran } = recorded(false);

		// Act
		await startup(steps);

		// Assert
		expect(ran).toEqual(['quit']);
	});

	it('should recover moves before the app is ready and starts', async () => {
		// Arrange
		const { steps, ran } = recorded(true);

		// Act
		await startup(steps);

		// Assert
		expect(ran).toEqual(['recover', 'ready', 'start']);
	});

	it('should start even when recovery fails', async () => {
		// Arrange
		const { steps, ran } = recorded(true);
		steps.recover = () => Promise.reject(new Error('journal unreadable'));

		// Act
		await startup(steps);

		// Assert
		expect(ran).toEqual(['ready', 'start']);
	});
});

// Helpers

function recorded(primary: boolean): { steps: StartupSteps; ran: string[] } {
	const ran: string[] = [];
	const steps: StartupSteps = {
		primary,
		recover: async () => {
			ran.push('recover');
		},
		ready: async () => {
			ran.push('ready');
		},
		start: () => ran.push('start'),
		quit: () => ran.push('quit')
	};
	return { steps, ran };
}
