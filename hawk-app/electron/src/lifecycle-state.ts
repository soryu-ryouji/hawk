export type LifecyclePhase = 'idle' | 'starting' | 'ready' | 'stopping' | 'failed' | 'updating';

export interface LifecycleState {
  generation: number;
  phase: LifecyclePhase;
  library?: string;
  connection?: { address: string; admin_token: string };
  error?: string;
}

/** Monotonic connection authority. Async callbacks must prove they still belong to the active generation. */
export class LifecycleStateStore {
  private state: LifecycleState = { generation: 0, phase: 'idle' };
  snapshot(): LifecycleState {
    return { ...this.state, connection: this.state.connection && { ...this.state.connection } };
  }
  begin(library: string): number {
    const generation = this.state.generation + 1;
    this.state = { generation, phase: 'starting', library };
    return generation;
  }
  isCurrent(generation: number): boolean {
    return generation === this.state.generation;
  }
  ready(generation: number, connection: { address: string; admin_token: string }): boolean {
    if (!this.isCurrent(generation) || (this.state.phase !== 'starting' && this.state.phase !== 'updating')) return false;
    this.state = { ...this.state, phase: 'ready', connection, error: undefined };
    return true;
  }
  fail(generation: number, error: string): boolean {
    if (!this.isCurrent(generation) || this.state.phase === 'failed') return false;
    this.state = { ...this.state, phase: 'failed', connection: undefined, error };
    return true;
  }
  stop(): number {
    const generation = this.state.generation + 1;
    this.state = { generation, phase: 'stopping' };
    return generation;
  }
  update(): number {
    const generation = this.state.generation + 1;
    this.state = { generation, phase: 'updating' };
    return generation;
  }
}
