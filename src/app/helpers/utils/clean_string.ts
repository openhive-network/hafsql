// Charcode 0 is invalid for Postgres
export const cleanString = (input: string) => {
	return input.replaceAll('\0', '').replaceAll('u0000', '')
}
