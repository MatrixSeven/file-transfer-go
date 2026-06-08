"use client";

import { useEffect } from "react";
import Clarity from '@microsoft/clarity';

export function ClarityInit() {
  useEffect(() => {
    Clarity.init("x3moaudk3h");
  }, []);

  return null;
}
