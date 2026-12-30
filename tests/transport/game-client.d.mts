import type { StagehandClient, RemoteService } from 'godot-stagehand';
export * from 'godot-stagehand';

interface Greeter extends RemoteService {
  echo(params: { value: string }): Promise<string>;
}
export function connect(address: string): Promise<StagehandClient & { services: { fixture?: Greeter } }>;
