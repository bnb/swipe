import type { Achievement } from '../../shared/achievements.ts';
import file from '../../../achievements/achievements.json';

/** Every achievement, from the one checked-in list. */
export const achievements: Achievement[] = (file as { achievements: Achievement[] }).achievements;
