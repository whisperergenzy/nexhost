const test = require("node:test");
const assert = require("node:assert/strict");

process.env.NEXHOST_INGRESS_ENABLED = "true";
process.env.NEXHOST_APPS_DOMAIN = "apps.example.test";

const ingress = require("../server/services/ingress.service");

test("host names map to server names only under the apps domain", () => {
    assert.equal(ingress.slugFromHost("myapp.apps.example.test"), "myapp");
    assert.equal(ingress.slugFromHost("MyApp.Apps.Example.Test:3000"), "myapp");
    assert.equal(ingress.slugFromHost("apps.example.test"), null);
    assert.equal(ingress.slugFromHost("panel.example.test"), null);
    assert.equal(ingress.slugFromHost("evil.com.apps.example.test"), "", "nested labels are not valid names");
    assert.equal(ingress.slugFromHost("a.apps.example.test"), "", "names must be at least 3 characters");
    assert.equal(ingress.slugFromHost(undefined), null);
});

test("slugs, ports and Docker arguments are built safely", () => {
    assert.equal(ingress.slugify("My Cool App!!"), "my-cool-app");
    assert.match(ingress.slugify("!!"), /^[a-z0-9-]{3,}$/);
    assert.equal(ingress.validatePort(8080), 8080);
    assert.equal(ingress.validatePort(80), null, "privileged ports are refused");
    assert.equal(ingress.validatePort(70000), null);
    assert.equal(ingress.validatePort("abc"), null);
    assert.deepEqual(ingress.dockerPublishArgs(null), []);
    assert.deepEqual(ingress.dockerPublishArgs({ hostPort: 20123, containerPort: 8080 }),
        ["--publish", "127.0.0.1:20123:8080", "--env", "PORT=8080"]);
    assert.equal(ingress.publicUrl("myapp"), "https://myapp.apps.example.test");
});

test("the feature stays off without the switch or a valid domain", () => {
    const saved = { enabled: process.env.NEXHOST_INGRESS_ENABLED, domain: process.env.NEXHOST_APPS_DOMAIN };
    try {
        process.env.NEXHOST_INGRESS_ENABLED = "false";
        assert.equal(ingress.isEnabled(), false);
        process.env.NEXHOST_INGRESS_ENABLED = "true";
        process.env.NEXHOST_APPS_DOMAIN = "not a domain!";
        assert.equal(ingress.isEnabled(), false);
        assert.equal(ingress.publicUrl("myapp"), null);
    } finally {
        process.env.NEXHOST_INGRESS_ENABLED = saved.enabled;
        process.env.NEXHOST_APPS_DOMAIN = saved.domain;
    }
});

