import { io } from "socket.io-client";

const SERVER_URL = import.meta.env.VITE_SERVER_URL || window.location.origin;

export const socket = io(SERVER_URL, {
  autoConnect: false,
  path: "/api/socket.io",
});
