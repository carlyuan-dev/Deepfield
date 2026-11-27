/** Host-reviewed, public environment settings for preinstalled benchmark assets.
 * Model tools cannot set this configuration. Preserve execution-control defaults.
 * A read-only /opt home may locate preinstalled data for libraries without a cache setting. */
export function evaluationRuntimeEnvironment(value?: Readonly<Record<string, string>>): Readonly<Record<string, string>> {
  if (value === undefined) return Object.freeze({});
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('evaluation_environment_invalid');
  const entries = Object.entries(value);
  const controls = /^(?:PATH|TMPDIR|USER|LOGNAME|SHELL|BASH_ENV|ENV|SHELLOPTS|BASHOPTS|CDPATH|IFS)$|^(?:GIT_|PYTHON|LD_|DYLD_)/;
  if (entries.length > 32 || entries.some(([key, item]) => !/^[A-Z][A-Z0-9_]{0,63}$/.test(key) || controls.test(key)
    || (key === 'HOME' && (typeof item !== 'string' || !/^\/opt\/[A-Za-z0-9_-]+(?:\/[A-Za-z0-9_-]+)*\/?$/.test(item)))
    || typeof item !== 'string' || item.length > 4096 || /[\x00-\x1f\x7f]/.test(item))) throw new Error('evaluation_environment_invalid');
  return Object.freeze(Object.fromEntries(entries));
}
