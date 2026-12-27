import { createApp } from 'vue';
import { Player } from '@suldashi/wgp';
import { getSongs, manifestUrl } from './api.ts';
import App from './App.vue';
import './style.css';

try {
  const songs = await getSongs();
  // The rate the server prepares songs with.
  const context = new AudioContext({ sampleRate: 48000 });
  const player = await Player.open(context, songs.map(manifestUrl));
  createApp(App, { player, songs }).mount('#app');
} catch (error) {
  console.error(error);
  document.querySelector('#app')!.textContent = 'The songs couldn\'t be loaded. Reload the page to try again.';
}
