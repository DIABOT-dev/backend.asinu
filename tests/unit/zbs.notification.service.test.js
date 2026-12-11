const {
  buildZbsTemplateRequest,
  sendZbsTemplate,
} = require('../../src/services/notification/zbs.notification.service');

const input = {
  phone: '+84 900 000 000',
  templateId: '12345',
  templateData: { customer_name: 'Demo' },
  trackingId: 'asinuTest123',
};

describe('Zalo ZBS template delivery', () => {
  test.each(['0900000000', '84900000000', '+84 900 000 000'])(
    'normalizes Vietnamese mobile number %s',
    (phone) => {
      expect(buildZbsTemplateRequest({ ...input, phone }).phone).toBe('84900000000');
    }
  );

  test('preserves the alphanumeric template ID format used by the Zalo API', () => {
    const templateId = '123abc456def7890abcd';
    expect(buildZbsTemplateRequest({ ...input, templateId }).template_id).toBe(templateId);
  });

  test('uses the OA token and sends exactly one request to the ZBS API', async () => {
    const fetchImpl = jest.fn().mockResolvedValue({
      ok: true,
      status: 200,
      json: async () => ({ error: 0, data: { msg_id: 'message123' } }),
    });

    await expect(
      sendZbsTemplate(input, { accessToken: 'fixture-token', fetchImpl })
    ).resolves.toEqual({
      status: 'accepted',
      trackingId: 'asinuTest123',
      messageId: 'message123',
    });
    expect(fetchImpl).toHaveBeenCalledTimes(1);
    expect(fetchImpl).toHaveBeenCalledWith(
      'https://business.openapi.zalo.me/message/template',
      expect.objectContaining({
        method: 'POST',
        headers: { access_token: 'fixture-token', 'Content-Type': 'application/json' },
        redirect: 'error',
        body: JSON.stringify({
          phone: '84900000000',
          template_id: '12345',
          template_data: { customer_name: 'Demo' },
          tracking_id: 'asinuTest123',
        }),
      })
    );
  });

  test('rejects missing or invalid inputs before contacting Zalo', async () => {
    const fetchImpl = jest.fn();
    await expect(sendZbsTemplate(input, { accessToken: '', fetchImpl })).rejects.toThrow(
      'ZALO_OA_ACCESS_TOKEN'
    );
    await expect(
      sendZbsTemplate({ ...input, phone: '0000' }, { accessToken: 'fixture-token', fetchImpl })
    ).rejects.toThrow('mobile number');
    await expect(
      sendZbsTemplate({ ...input, templateId: '' }, { accessToken: 'fixture-token', fetchImpl })
    ).rejects.toThrow('approved template');
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  test('returns the Zalo error code without exposing the upstream message', async () => {
    const fetchImpl = jest.fn().mockResolvedValue({
      ok: true,
      status: 200,
      json: async () => ({ error: -124, message: 'private response data' }),
    });
    await expect(
      sendZbsTemplate(input, { accessToken: 'fixture-token', fetchImpl })
    ).rejects.toThrow(/^ZBS rejected the message \(HTTP 200, ZBS -124\)\.$/);
    expect(fetchImpl).toHaveBeenCalledTimes(1);
  });

  test('does not resend when a server error leaves the delivery outcome unknown', async () => {
    const fetchImpl = jest.fn().mockResolvedValue({ ok: false, status: 502 });
    await expect(
      sendZbsTemplate(input, { accessToken: 'fixture-token', fetchImpl })
    ).rejects.toThrow('outcome is unknown');
    expect(fetchImpl).toHaveBeenCalledTimes(1);
  });

  test('does not resend when the network result is unknown', async () => {
    const fetchImpl = jest.fn().mockRejectedValue(new Error('network failure'));
    await expect(
      sendZbsTemplate(input, { accessToken: 'fixture-token', fetchImpl })
    ).rejects.toThrow('outcome is unknown');
    expect(fetchImpl).toHaveBeenCalledTimes(1);
  });
});
