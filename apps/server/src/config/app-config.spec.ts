import { loadAppConfig } from './app-config';

describe('scan notification configuration', () => {
  const env = {
    DATABASE_URL: 'postgres://unused',
    AUTH_TOKEN_SECRET: 'a'.repeat(32),
  };
  it.each([undefined, ''])('disables notifications for %s', (token) => {
    expect(
      loadAppConfig({ ...env, SCAN_NOTIFICATION_TOKEN: token })
        .scanNotificationToken,
    ).toBe('');
  });
  it.each(['a'.repeat(32), 'Ab09-._~+/'.repeat(4) + '=='])(
    'accepts bearer syntax',
    (token) => {
      expect(
        loadAppConfig({ ...env, SCAN_NOTIFICATION_TOKEN: token })
          .scanNotificationToken,
      ).toBe(token);
    },
  );
  it.each([
    'a'.repeat(31),
    'secret '.repeat(6),
    'x'.repeat(32) + '\n',
    'x'.repeat(32) + ':',
    '='.repeat(32),
  ])('rejects invalid secrets without disclosing them', (token) => {
    let message = '';
    try {
      loadAppConfig({ ...env, SCAN_NOTIFICATION_TOKEN: token });
    } catch (error) {
      message = (error as Error).message;
    }
    expect(message).toContain('SCAN_NOTIFICATION_TOKEN');
    expect(message).not.toContain(token);
  });
});
