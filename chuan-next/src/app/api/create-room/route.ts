import { NextRequest, NextResponse } from 'next/server';

const GO_BACKEND_URL = process.env.GO_BACKEND_URL || 'http://localhost:8080';

export async function POST(request: NextRequest) {
  try {
    console.log('API Route: Creating room, proxying to:', `${GO_BACKEND_URL}/api/create-room`);
    
    // 转发请求体（包含 password 和 type 字段）
    let body = '{}';
    try {
      const reqBody = await request.json();
      body = JSON.stringify(reqBody);
    } catch {
      // 空body兼容
    }

    const response = await fetch(`${GO_BACKEND_URL}/api/create-room`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
      },
      body,
    });

    const data = await response.json();
    
    console.log('Backend response:', response.status, data);
    
    return NextResponse.json(data, { status: response.status });
  } catch (error) {
    console.error('API Route Error:', error);
    return NextResponse.json(
      { error: 'Failed to create room', details: error instanceof Error ? error.message : 'Unknown error' },
      { status: 500 }
    );
  }
}
