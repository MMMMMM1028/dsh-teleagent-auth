// Loaded by the DSH Host generation so credential payload objects use the
// credentials provider's JavaScript realm and pass its strict JSON validator.
export function createGrantRecord(type, token, deviceId, installId) {
  return {
    kind: 'grant',
    payload: { type, token, deviceId, installId },
  };
}
