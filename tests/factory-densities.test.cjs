'use strict';
const test=require('node:test'),assert=require('node:assert/strict');
const densities=require('../data/factory-densities.json');
const {grades}=require('../data/materials.json');

test('Quote densities are positive g/cm³ values keyed by exact catalogue grade',()=>{
  for(const [id,value] of Object.entries(densities)){
    assert.ok(Object.hasOwn(grades,id),id);
    assert.ok(Number.isFinite(value)&&value>0&&value<30,id);
  }
  for(const id of ['6061','7075','AISI 304','松木 乾燥軟木','ADC12 鑄態'])
    assert.equal(Object.hasOwn(densities,id),false,id);
});

test('The allowance is in the blank dimensions and temper-specific values remain distinct',()=>{
  const blankMm3=103*67*15;
  assert.ok(Math.abs(blankMm3*densities['6061-T6']/1e6-0.2794905)<1e-12);
  assert.equal(densities['7075-T651'],2.81);
  assert.equal(densities['JIS S45C 正常化'],7.87);
  assert.equal(densities['H13 退火'],7.8);
  assert.equal(densities['AISI 304 退火'],7.9);
  assert.equal(densities['17-4 PH H1150'],7.82);
  assert.equal(densities['17-4 PH H900'],7.8);
});
