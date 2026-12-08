import { mount } from 'svelte';
import './app.css';
import App from './App.svelte';
import { achievements } from './lib/achievements.ts';
import { Culler } from './lib/culler.svelte.ts';

const target = document.getElementById('app');
if (!target) throw new Error('index.html is missing #app');

// Settings load before the first paint, so the start screen never changes shape after it shows.
const api = window.swipe;
const culler = new Culler(api, achievements, await api.settings(), () => ({
	width: Math.round(innerWidth * devicePixelRatio),
	height: Math.round(innerHeight * devicePixelRatio)
}));
mount(App, { target, props: { culler } });
