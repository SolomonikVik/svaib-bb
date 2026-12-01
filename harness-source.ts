export const HARNESS_SOURCE = 'https://github.com/SolomonikVik/svaib-plugin.git';
export const PI_HARNESS_SOURCE = 'git:github.com/SolomonikVik/svaib-plugin';

const officialRepository = 'solomonikvik/svaib-plugin';
export function officialGit(source: unknown) {
  if (typeof source !== 'string') return false;
  const repo = source.toLowerCase().replace(/^(?:https:\/\/github\.com\/|ssh:\/\/git@github\.com\/|git@github\.com:)/, '').replace(/\.git$/, '');
  return repo === officialRepository;
}
