'use strict';

import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, existsSync } from 'node:fs';
import { resolve } from 'node:path';

describe('Logout & User API Configuration', () => {
  it('configures Approuter logout and user-api routes in xs-app.json', () => {
    const xsAppPath = resolve(process.cwd(), 'app/dashboard/xs-app.json');
    assert.equal(existsSync(xsAppPath), true, 'xs-app.json must exist');

    const xsAppContent = JSON.parse(readFileSync(xsAppPath, 'utf8'));

    // Verify logout object
    assert.ok(xsAppContent.logout, 'xs-app.json must define logout property');
    assert.equal(xsAppContent.logout.logoutEndpoint, '/logout');
    assert.equal(xsAppContent.logout.logoutPage, '/logout.html');

    // Verify logout page is served with authenticationType: none so redirect does not loop
    const logoutRoute = xsAppContent.routes.find((r) => r.source === '^/logout.html$');
    assert.ok(logoutRoute, 'A dedicated route for ^/logout.html$ must exist');
    assert.equal(logoutRoute.authenticationType, 'none');

    // Verify user-api route
    const userApiRoute = xsAppContent.routes.find((r) => r.source === '^/user-api(.*)');
    assert.ok(userApiRoute, 'A route for ^/user-api(.*) must exist');
    assert.equal(userApiRoute.service, 'sap-approuter-userapi');
  });

  it('provides a valid and branded logout.html page', () => {
    const logoutHtmlPath = resolve(process.cwd(), 'app/dashboard/webapp/logout.html');
    assert.equal(existsSync(logoutHtmlPath), true, 'logout.html must exist in webapp folder');

    const html = readFileSync(logoutHtmlPath, 'utf8');
    assert.match(html, /<!DOCTYPE html>/i);
    assert.match(html, /Logged Out/i);
    assert.match(html, /Nordic Naturals/i);
    assert.match(html, /Log In Again/i);
    assert.match(html, /index\.html/);
    assert.match(html, /sessionStorage\.clear/);
  });

  it('provides user model and logout handlers in SAPUI5 frontend', () => {
    const componentPath = resolve(process.cwd(), 'app/dashboard/webapp/Component.js');
    const componentJs = readFileSync(componentPath, 'utf8');
    assert.match(componentJs, /userModel/);
    assert.match(componentJs, /\/user-api\/currentUser/);

    const dashCtrlPath = resolve(process.cwd(), 'app/dashboard/webapp/controller/Dashboard.controller.js');
    const dashCtrlJs = readFileSync(dashCtrlPath, 'utf8');
    assert.match(dashCtrlJs, /onLogout/);
    assert.match(dashCtrlJs, /_executeLogout/);
    assert.match(dashCtrlJs, /\/logout/);

    const exCtrlPath = resolve(process.cwd(), 'app/dashboard/webapp/controller/Exceptions.controller.js');
    const exCtrlJs = readFileSync(exCtrlPath, 'utf8');
    assert.match(exCtrlJs, /onLogout/);
    assert.match(exCtrlJs, /_executeLogout/);
    assert.match(exCtrlJs, /\/logout/);
  });
});
