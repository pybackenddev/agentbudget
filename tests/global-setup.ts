import { execSync } from 'node:child_process';

/** Build dist/ once so CLI-spawning tests run the real bundle. */
export default function setup(): void {
  execSync('npm run build', { stdio: 'pipe' });
}
