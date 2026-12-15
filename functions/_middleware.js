export function onRequest(context) {
  const { hostname, pathname, search } = new URL(context.request.url);
  if (hostname === "www.palebluenexus.com") {
    return Response.redirect(`https://palebluenexus.com${pathname}${search}`, 301);
  }
  return context.next();
}
