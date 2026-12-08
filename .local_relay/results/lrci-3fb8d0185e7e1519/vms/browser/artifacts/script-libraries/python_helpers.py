def triple(value):
    return value * 3

async def through_javascript(value):
    return await functions.call("JS add", value, 1)

async def verify_api():
    response = await minipost.requests.send("library-api:echo")
    pm.test("Python HTTP status", lambda: pm.expect(response["status"]).to.equal(200))
    store.set("pythonHttp", response["body"])
    return response["body"]
