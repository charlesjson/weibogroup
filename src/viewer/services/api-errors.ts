/** Public input/lifecycle failures; messages must contain no provider or database details. */
export class ApiRequestError extends Error {
  constructor(
    readonly code: string,
    message: string,
    readonly statusCode = 400,
  ) {
    super(message);
  }
}
