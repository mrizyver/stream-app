// Leave the developer's preview and its in-memory rooms untouched.
export const webPort = Number(process.env.ROOMTONE_WEB_TEST_PORT ?? 5174)
export const roomPort = Number(process.env.ROOMTONE_WEB_ROOM_PORT ?? 10787)
export const webOrigin = 'http://127.0.0.1:' + webPort
export const roomOrigin = 'http://127.0.0.1:' + roomPort
