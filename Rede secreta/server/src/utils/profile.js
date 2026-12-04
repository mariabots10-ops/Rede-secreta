const avatarGraphemeSegmenter = new Intl.Segmenter('und', { granularity: 'grapheme' });
const avatarEmojiCharacters = /^[\p{Extended_Pictographic}\p{Emoji_Modifier}\p{Regional_Indicator}\uFE0F\u200D\u20E3#*0-9]+$/u;
const regionalIndicator = /^\p{Regional_Indicator}$/u;
const keycapEmoji = /^[#*0-9]\uFE0F?\u20E3$/u;

export function isValidAvatarEmoji(value) {
	if (typeof value !== 'string' || value.length === 0 || value.length > 16) return false;
	if (!avatarEmojiCharacters.test(value)) return false;
	if ([...avatarGraphemeSegmenter.segment(value)].length !== 1) return false;
	if (keycapEmoji.test(value)) return true;

	const codePoints = Array.from(value);
	if (codePoints.length === 2 && codePoints.every((character) => regionalIndicator.test(character))) return true;
	return /\p{Extended_Pictographic}/u.test(value);
}
