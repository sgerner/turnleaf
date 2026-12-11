import { mount } from 'svelte';
import App from './App.svelte';
import './app.css';
import { bootstrapBootLocale } from './lib/i18n/index.svelte';
import { bootstrapBootTheme, readBootThemeCache } from './lib/themes/themes';

async function start(): Promise<void> {
  const [boot] = await Promise.all([bootstrapBootTheme(), bootstrapBootLocale()]);
  mount(App, {
    target: document.getElementById('app')!,
    props: {
      initialTheme: boot.theme,
      initialMode: readBootThemeCache()?.mode ?? 'system',
    },
  });
}

void start();
