import { imageThumb } from '../ffmpeg/index.js'
import { Boom } from './boom.js'

export async function extractImageThumbFallback(input, width = 32) {
	const thumb = await imageThumb(input, width)
	if (!thumb) throw new Boom('could not generate image thumbnail (install sharp, @napi-rs/image or jimp)')
	return thumb
}
