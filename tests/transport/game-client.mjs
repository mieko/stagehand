import { defineGame } from 'godot-stagehand';
export * from 'godot-stagehand';

export const connect = defineGame({
  services: { fixture: { contract: 'Fixture', version: '1' } },
});
