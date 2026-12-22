import assert from "node:assert/strict";
import { test } from "node:test";
import { normalizeSvg } from "./normalize-svg";

const NS = 'xmlns="http://www.w3.org/2000/svg"';

test("root without width/height leaves a child rect's size alone", () => {
  const body = '<rect width="10" height="4" fill="#000"/><path d="M0 0h24v24"/></svg>';
  assert.equal(
    normalizeSvg(`<svg ${NS} viewBox="0 0 24 24">${body}`),
    `<svg height="128" width="128" ${NS} viewBox="0 0 24 24">${body}`,
  );
});

test("root without width/height leaves a child stroke-width alone", () => {
  const body = '<path stroke="#000" stroke-width="2" d="M0 0h24"/></svg>';
  assert.equal(
    normalizeSvg(`<svg ${NS} viewBox="0 0 24 24">${body}`),
    `<svg height="128" width="128" ${NS} viewBox="0 0 24 24">${body}`,
  );
});

test("root with stroke-width but no width keeps its stroke-width", () => {
  assert.equal(
    normalizeSvg(`<svg ${NS} viewBox="0 0 24 24" stroke-width="2"><path d="M0 0"/></svg>`),
    `<svg height="128" width="128" ${NS} viewBox="0 0 24 24" stroke-width="2"><path d="M0 0"/></svg>`,
  );
});

test("root with only height gets a width and leaves children alone", () => {
  const body = '<rect width="10" height="4"/></svg>';
  assert.equal(
    normalizeSvg(`<svg ${NS} height="24" viewBox="0 0 24 24">${body}`),
    `<svg width="128" ${NS} height="128" viewBox="0 0 24 24">${body}`,
  );
});

test("root with both is resized in place and leaves children alone", () => {
  const body = '<rect width="10" height="4" stroke-width="2"/></svg>';
  assert.equal(
    normalizeSvg(`<svg ${NS} width="24" height="24" viewBox="0 0 24 24">${body}`),
    `<svg ${NS} width="128" height="128" viewBox="0 0 24 24">${body}`,
  );
});

test("missing viewBox is built from the root's size, not a child's viewBox", () => {
  const body = '<symbol viewBox="0 0 5 5"><rect width="5" height="5"/></symbol></svg>';
  assert.equal(
    normalizeSvg(`<svg ${NS} width="48px" height="32px">${body}`),
    `<svg viewBox="0 0 48 32" ${NS} width="128" height="128">${body}`,
  );
});

test("missing viewBox is not invented from a child's size", () => {
  const out = normalizeSvg(`<svg ${NS}><rect width="10" height="4"/></svg>`);
  assert.equal(out, `<svg height="128" width="128" ${NS}><rect width="10" height="4"/></svg>`);
});

test("single-quoted root attributes are replaced, not duplicated", () => {
  assert.equal(
    normalizeSvg("<svg xmlns='http://www.w3.org/2000/svg' width='24' height='24'><g/></svg>"),
    "<svg viewBox=\"0 0 24 24\" xmlns='http://www.w3.org/2000/svg' width=\"128\" height=\"128\"><g/></svg>",
  );
});

test("prolog and comments before the root are skipped", () => {
  const head = '<?xml version="1.0"?><!-- <svg width="1"> --><!DOCTYPE svg>';
  assert.equal(
    normalizeSvg(`${head}<svg viewBox="0 0 24 24" aria-label="a > b"><rect width="3" height="3"/></svg>`),
    `${head}<svg ${NS} height="128" width="128" viewBox="0 0 24 24" aria-label="a > b"><rect width="3" height="3"/></svg>`,
  );
});
