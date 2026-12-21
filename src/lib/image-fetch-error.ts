// Thrown when a candidate image can't be used (fetch failed, not an image,
// wraps a raster…). process-logo moves on to the next candidate on this error
// and fails the run on any other.
export class ImageFetchError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ImageFetchError";
  }
}
